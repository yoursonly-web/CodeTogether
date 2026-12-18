import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg, { type PoolClient } from 'pg';
import { makeSignature } from 'better-auth/crypto';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { createInvitationToken, DEFAULT_INVITATION_TTL_SECONDS } from '../src/collaboration/invitation-tokens.js';
import { getWorkspaceAccess, requireWorkspacePermission, withWorkspacePermission, WorkspacePermissionError, type WorkspacePermission } from '../src/collaboration/permissions.js';

function testDatabase() {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database, 'TEST_DATABASE_URL is required; application database is never used.');
  assert.ok(new URL(database).pathname.endsWith('_test'), 'Integration database name must end in _test.');
  return database;
}
const sqlError = (code: string) => (error: unknown) => error instanceof Error && 'code' in error && error.code === code;
const denied = (status: number) => (error: unknown) => error instanceof WorkspacePermissionError && error.statusCode === status;
const migrations = new URL('../src/db/migrations/', import.meta.url);

test('migration 004 preserves a populated Phase 3 schema and validates checksum integrity', async t => {
  const connectionString = testDatabase();
  const admin = createPool(connectionString);
  const schema = 'collaboration_migration_' + randomUUID().replaceAll('-', '');
  const temporary = await mkdtemp(join(tmpdir(), 'codetogether-migration-'));
  let isolated: pg.Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    isolated = new pg.Pool({ connectionString, options: `-c search_path=${schema}`, max: 2 });
    const oldDirectory = new URL('./', pathToFileURL(join(temporary, 'placeholder')));
    for (const name of ['001_auth.sql', '002_identity_constraints.sql', '003_workspace.sql']) {
      await cp(new URL(name, migrations), new URL(name, oldDirectory));
    }
    await runMigrations(isolated, oldDirectory);
    const owner = randomUUID();
    await isolated.query('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [owner, 'Existing user', owner + '@example.test']);
    const before = (await isolated.query(`INSERT INTO workspaces (owner_id, name, language, code, stdin, version)
      VALUES ($1, 'Existing workspace', 'python', 'print(42)', 'saved input', 7) RETURNING *`, [owner])).rows[0];
    await t.test('new migration preserves existing identities, fields, versions and timestamps', async () => {
      assert.deepEqual(await runMigrations(isolated!), ['004_collaboration_foundation.sql', '005_membership_owner_cascade.sql', '006_durable_document_writer.sql']);
      const after = (await isolated!.query('SELECT * FROM workspaces WHERE id = $1', [before.id])).rows[0];
      assert.deepEqual(after, { ...before, mode: 'personal', participant_connection_limit: 5, authorization_version: '1' });
      assert.equal((await isolated!.query('SELECT count(*)::int AS total FROM "user"')).rows[0].total, 1);
      assert.equal((await isolated!.query('SELECT count(*)::int AS total FROM workspace_documents')).rows[0].total, 0);
    });
    await t.test('runner replays without changes and every source checksum matches the ledger', async () => {
      assert.deepEqual(await runMigrations(isolated!), []);
      const rows = (await isolated!.query('SELECT name, checksum FROM schema_migrations ORDER BY name')).rows;
      assert.equal(rows.length, 6);
      for (const row of rows) {
        const source = (await readFile(new URL(row.name, migrations), 'utf8')).replace(/\r\n/g, '\n');
        assert.equal(row.checksum, createHash('sha256').update(source).digest('hex'));
      }
    });
    await t.test('runner refuses checksum tampering without applying replacement SQL', async () => {
      await isolated!.query("UPDATE schema_migrations SET checksum = 'tampered' WHERE name = '004_collaboration_foundation.sql'");
      await assert.rejects(runMigrations(isolated!), /An applied migration changed: 004_collaboration_foundation.sql/);
      assert.equal((await isolated!.query('SELECT mode FROM workspaces WHERE id = $1', [before.id])).rows[0].mode, 'personal');
    });
  } finally {
    await isolated?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
    await rm(temporary, { recursive: true, force: true });
  }
});

test('collaborative schema, authorization and legacy HTTP isolation', async t => {
  const database = testDatabase();
  const pool = createPool(database);
  await runMigrations(pool);
  const config = readConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: database });
  const { app } = await createApp(config, pool, false);
  const users = Array.from({ length: 4 }, () => randomUUID());
  const [owner, editor, viewer, outsider] = users;
  const sessionIds: string[] = [], cookies: string[] = [];
  t.after(async () => {
    await app.close();
    try { await pool.query('DELETE FROM "user" WHERE id = ANY($1::uuid[])', [users]); }
    finally { await pool.end(); }
  });
  for (const user of users) {
    await pool.query('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [user, 'Collaboration test', user + '@example.test']);
    const token = randomUUID(), session = randomUUID(); sessionIds.push(session);
    await pool.query('INSERT INTO "session" (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, clock_timestamp() + interval \'1 day\', now())', [session, token, user]);
    cookies.push('codetogether.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, config.secret)));
  }
  const personal = (await pool.query("INSERT INTO workspaces (owner_id, name, language, code, stdin) VALUES ($1, 'Personal', 'python', 'print(42)', 'input') RETURNING *", [owner])).rows[0];
  const shared = (await pool.query("INSERT INTO workspaces (owner_id, name, language, code, stdin) VALUES ($1, 'Shared', 'java', 'class Main {}', 'shared input') RETURNING *", [owner])).rows[0];
  const principal = (index: number) => ({ userId: users[index], sessionId: sessionIds[index] });
  // No Yjs dependency is installed. These are explicitly opaque schema fixtures,
  // not a claim that a production Yjs snapshot has been validated.
  const state = Buffer.from([0, 0]);
  const transaction = async (operation: (client: PoolClient) => Promise<void>) => {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await operation(client); await client.query('COMMIT'); }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  };
  const waitUntilBlocked = async (pid: number) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await pool.query('SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked', [pid])).rows[0].blocked) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Expected transaction to wait on the workspace lock.');
  };
  const addInvite = async (extra: { role?: string; creator?: string; hash?: Buffer; expired?: boolean } = {}) => {
    const hash = extra.hash ?? createInvitationToken().hash;
    return (await pool.query(`INSERT INTO workspace_invitations (workspace_id, token_hash, role, created_by, created_at, expires_at)
      VALUES ($1, $2, $3, $4, statement_timestamp() - interval '2 days',
        CASE WHEN $5 THEN statement_timestamp() - interval '1 day' ELSE statement_timestamp() + interval '1 day' END)
      RETURNING *`, [shared.id, hash, extra.role ?? 'viewer', extra.creator ?? owner, extra.expired ?? false])).rows[0];
  };

  await t.test('incomplete conversion rolls back; mode and version must transition atomically with a document', async () => {
    await assert.rejects(pool.query("UPDATE workspaces SET mode = 'collaborative' WHERE id = $1", [shared.id]), sqlError('23514'));
    await assert.rejects(transaction(async client => {
      await client.query("UPDATE workspaces SET mode = 'collaborative', version = version + 1 WHERE id = $1", [shared.id]);
    }), sqlError('23514'));
    assert.equal((await pool.query('SELECT mode, version FROM workspaces WHERE id = $1', [shared.id])).rows[0].mode, 'personal');
    await transaction(async client => {
      await client.query("UPDATE workspaces SET mode = 'collaborative', version = version + 1 WHERE id = $1 AND mode = 'personal' AND version = $2", [shared.id, shared.version]);
      await client.query('INSERT INTO workspace_documents (workspace_id, state) VALUES ($1, $2)', [shared.id, state]);
    });
    const row = (await pool.query('SELECT * FROM workspaces WHERE id = $1', [shared.id])).rows[0];
    assert.equal(row.version, 2); assert.equal(row.code, shared.code); assert.equal(row.stdin, shared.stdin);
  });
  await t.test('owner identity is immutable, owner member rows and reverse conversion are rejected', async () => {
    for (const id of [personal.id, shared.id]) {
      await assert.rejects(pool.query('UPDATE workspaces SET owner_id = $2 WHERE id = $1', [id, editor]), sqlError('23514'));
    }
    await assert.rejects(pool.query("UPDATE workspaces SET mode = 'personal' WHERE id = $1", [shared.id]), sqlError('23514'));
    await assert.rejects(pool.query("INSERT INTO workspace_members VALUES ($1, $2, 'editor', now(), now())", [shared.id, owner]), sqlError('23514'));
    await assert.rejects(pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer')", [personal.id, viewer]), sqlError('23514'));
  });
  await t.test('members are unique, foreign keys and editor/viewer role constraints are enforced', async () => {
    await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')", [shared.id, editor, viewer]);
    await assert.rejects(pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer')", [shared.id, editor]), sqlError('23505'));
    for (const role of ['owner', 'admin', 'EDITOR', '']) {
      await assert.rejects(pool.query('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)', [shared.id, outsider, role]), sqlError('23514'));
    }
    await assert.rejects(pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer')", [shared.id, randomUUID()]), sqlError('23503'));
    await assert.rejects(pool.query('UPDATE workspace_members SET workspace_id = $2 WHERE workspace_id = $1 AND user_id = $3', [shared.id, personal.id, editor]), sqlError('23514'));
  });
  await t.test('five connection default is configurable with validated bounds, independent of membership count', async () => {
    assert.equal((await pool.query('SELECT participant_connection_limit FROM workspaces WHERE id = $1', [shared.id])).rows[0].participant_connection_limit, 5);
    await pool.query('UPDATE workspaces SET participant_connection_limit = 7 WHERE id = $1', [shared.id]);
    for (const limit of [0, -1, 101]) await assert.rejects(pool.query('UPDATE workspaces SET participant_connection_limit = $2 WHERE id = $1', [shared.id, limit]), sqlError('23514'));
    assert.equal((await pool.query('SELECT participant_connection_limit FROM workspaces WHERE id = $1', [shared.id])).rows[0].participant_connection_limit, 7);
  });
  await t.test('effective roles derive the single owner and enforce every permission boundary', async () => {
    const actions: WorkspacePermission[] = ['read', 'editContent', 'editMetadata', 'deleteWorkspace', 'manageMembers', 'manageInvitations', 'convertWorkspace'];
    const allowed = [['read', 'editContent', 'editMetadata', 'deleteWorkspace', 'manageMembers', 'manageInvitations'], ['read', 'editContent'], ['read']];
    for (let index = 0; index < 3; index++) {
      assert.equal((await getWorkspaceAccess(pool, shared.id, users[index]))?.role, ['owner', 'editor', 'viewer'][index]);
      for (const action of actions) {
        if (allowed[index].includes(action)) await requireWorkspacePermission(pool, shared.id, users[index], action);
        else await assert.rejects(requireWorkspacePermission(pool, shared.id, users[index], action), denied(403));
      }
    }
    assert.equal((await requireWorkspacePermission(pool, personal.id, owner, 'convertWorkspace')).role, 'owner');
    for (const user of [editor, viewer, outsider]) assert.equal(await getWorkspaceAccess(pool, personal.id, user), null);
  });
  await t.test('guests, missing resources and nonmembers never gain workspace access', async () => {
    assert.equal(await getWorkspaceAccess(pool, shared.id, null), null);
    await assert.rejects(requireWorkspacePermission(pool, shared.id, null, 'read'), denied(401));
    for (const id of [shared.id, randomUUID()]) await assert.rejects(requireWorkspacePermission(pool, id, outsider, 'read'), denied(404));
    assert.equal(await getWorkspaceAccess(pool, shared.id, outsider), null);
  });
  await t.test('transaction helper verifies the bound live session and refuses expired, foreign or missing sessions', async () => {
    let invoked = false;
    for (const who of [null, { userId: owner, sessionId: sessionIds[1] }, { userId: owner, sessionId: randomUUID() }]) {
      await assert.rejects(withWorkspacePermission(pool, who, shared.id, 'editContent', async () => { invoked = true; }), denied(401));
    }
    await pool.query('UPDATE "session" SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [sessionIds[3]]);
    await assert.rejects(withWorkspacePermission(pool, principal(3), shared.id, 'read', async () => { invoked = true; }), denied(401));
    assert.equal(invoked, false);
    await assert.rejects(withWorkspacePermission(pool, principal(2), shared.id, 'editContent', async () => { invoked = true; }), denied(403));
    assert.equal(invoked, false);
    await pool.query('UPDATE "session" SET "expiresAt" = clock_timestamp() + interval \'1 day\' WHERE id = $1', [sessionIds[3]]);
  });
  await t.test('authorized transactions commit and callback failures roll back all changes', async () => {
    const result = await withWorkspacePermission(pool, principal(0), shared.id, 'editMetadata', async client => {
      await client.query("UPDATE workspaces SET name = 'Renamed', language = 'cpp', version = version + 1 WHERE id = $1", [shared.id]);
      return 'committed';
    });
    assert.equal(result, 'committed');
    await assert.rejects(withWorkspacePermission(pool, principal(0), shared.id, 'editMetadata', async client => {
      await client.query("UPDATE workspaces SET name = 'Rolled back' WHERE id = $1", [shared.id]);
      throw new Error('callback failed');
    }), /callback failed/);
    assert.equal((await pool.query('SELECT name FROM workspaces WHERE id = $1', [shared.id])).rows[0].name, 'Renamed');
  });
  await t.test('session expiration during a transaction rejects the result and rolls back its writes', async () => {
    await assert.rejects(withWorkspacePermission(pool, principal(0), shared.id, 'editMetadata', async client => {
      await client.query("UPDATE workspaces SET name = 'Must roll back' WHERE id = $1", [shared.id]);
      await client.query('UPDATE "session" SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [sessionIds[0]]);
    }), denied(401));
    assert.equal((await pool.query('SELECT name FROM workspaces WHERE id = $1', [shared.id])).rows[0].name, 'Renamed');
  });
  await t.test('membership changes advance authorization version and invalidate previously checked editor access', async () => {
    const before = (await getWorkspaceAccess(pool, shared.id, editor))!;
    await withWorkspacePermission(pool, principal(0), shared.id, 'manageMembers', async client => {
      await client.query("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2", [shared.id, editor]);
    });
    assert.ok(BigInt((await getWorkspaceAccess(pool, shared.id, editor))!.authorizationVersion) > BigInt(before.authorizationVersion));
    await assert.rejects(withWorkspacePermission(pool, principal(1), shared.id, 'editContent', async () => {}), denied(403));
    await pool.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [shared.id, editor]);
    await assert.rejects(withWorkspacePermission(pool, principal(1), shared.id, 'read', async () => {}), denied(404));
    await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor')", [shared.id, editor]);
  });
  await t.test('database guard rejects legacy whole-document SQL, including unchanged content assignments', async () => {
    await assert.rejects(pool.query("UPDATE workspaces SET code = 'overwritten', stdin = 'overwritten', version = version + 1 WHERE id = $1", [shared.id]), sqlError('23514'));
    await assert.rejects(pool.query('UPDATE workspaces SET code = code, stdin = stdin WHERE id = $1', [shared.id]), sqlError('23514'));
    const row = (await pool.query('SELECT code, stdin FROM workspaces WHERE id = $1', [shared.id])).rows[0];
    assert.deepEqual(row, { code: shared.code, stdin: shared.stdin });
  });
  await t.test('an autosave already waiting during conversion cannot overwrite the newly collaborative document', async () => {
    const id = (await pool.query("INSERT INTO workspaces (owner_id, name, language, code) VALUES ($1, 'Conversion race', 'python', 'original') RETURNING id", [owner])).rows[0].id;
    const converting = await pool.connect(), saving = await pool.connect();
    let pending: Promise<pg.QueryResult> | undefined;
    try {
      const pid = (await saving.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await converting.query('BEGIN');
      await converting.query("UPDATE workspaces SET mode = 'collaborative', version = version + 1 WHERE id = $1 AND version = 1 AND mode = 'personal'", [id]);
      await converting.query('INSERT INTO workspace_documents (workspace_id, state) VALUES ($1, $2)', [id, state]);
      pending = saving.query("UPDATE workspaces SET code = 'stale edit', version = version + 1 WHERE id = $1 AND version = 1 AND mode = 'personal' RETURNING id", [id]);
      await waitUntilBlocked(pid);
      await converting.query('COMMIT');
      assert.equal((await pending).rowCount, 0);
      assert.deepEqual((await pool.query('SELECT mode, code, version FROM workspaces WHERE id = $1', [id])).rows[0], { mode: 'collaborative', code: 'original', version: 2 });
    } finally {
      await converting.query('ROLLBACK');
      await pending;
      converting.release(); saving.release();
      await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    }
  });
  await t.test('member removal waits for an authorized transaction; subsequent editor writes are denied', async () => {
    let release!: () => void, started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const revoking = await pool.connect();
    let removal: Promise<pg.QueryResult> | undefined;
    const writing = withWorkspacePermission(pool, principal(1), shared.id, 'editContent', async client => {
      started(); await gate;
      await client.query('UPDATE workspace_documents SET committed_seq = committed_seq + 1 WHERE workspace_id = $1', [shared.id]);
    });
    try {
      await ready;
      const pid = (await revoking.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      removal = revoking.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [shared.id, editor]);
      await waitUntilBlocked(pid);
      release(); await writing; await removal;
      await assert.rejects(withWorkspacePermission(pool, principal(1), shared.id, 'editContent', async () => { assert.fail('Removed editor callback ran.'); }), denied(404));
    } finally {
      release(); await Promise.allSettled([writing, removal]); revoking.release();
      await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor') ON CONFLICT DO NOTHING", [shared.id, editor]);
    }
  });
  await t.test('legacy personal endpoints exclude shared reads and reject owner autosave/delete without leaking to others', async () => {
    for (let index = 0; index < cookies.length; index++) {
      const list = await app.inject({ url: '/api/workspaces', headers: { cookie: cookies[index] } });
      assert.equal(list.statusCode, 200);
      assert.equal(list.json().workspaces.some((row: { id: string }) => row.id === shared.id), false);
      const detail = await app.inject({ url: '/api/workspaces/' + shared.id, headers: { cookie: cookies[index] } });
      assert.equal(detail.statusCode, 404);
      for (const method of ['PATCH', 'DELETE'] as const) {
        const response = await app.inject({ method, url: '/api/workspaces/' + shared.id, headers: { cookie: cookies[index], origin: config.origin }, payload: method === 'PATCH' ? { version: 3, code: 'stale autosave' } : { version: 3 } });
        assert.equal(response.statusCode, index === 0 ? 409 : 404);
        if (index === 0) assert.equal(response.json().code, 'COLLABORATION_REQUIRED');
      }
    }
    assert.equal((await app.inject({ url: '/api/workspaces/' + shared.id })).statusCode, 401);
    const row = (await pool.query('SELECT code FROM workspaces WHERE id = $1', [shared.id])).rows[0];
    assert.equal(row.code, shared.code);
  });
  await t.test('invitations default to hashed viewer grants with exactly 24 hours and one use', async () => {
    const secret = createInvitationToken();
    const row = (await pool.query('INSERT INTO workspace_invitations (workspace_id, token_hash, created_by) VALUES ($1, $2, $3) RETURNING *', [shared.id, secret.hash, owner])).rows[0];
    assert.equal(row.role, 'viewer'); assert.equal(row.max_uses, 1); assert.equal(row.use_count, 0);
    assert.equal((row.expires_at.getTime() - row.created_at.getTime()) / 1000, DEFAULT_INVITATION_TTL_SECONDS);
    assert.deepEqual(row.token_hash, secret.hash);
    assert.ok(!JSON.stringify(row).includes(secret.token));
    const columns = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'workspace_invitations'")).rows.map(row => row.column_name);
    assert.ok(!columns.includes('token')); assert.ok(!columns.includes('raw_token'));
  });
  await t.test('invitation constraints reject duplicate hashes, invalid roles/issuers and malformed digests', async () => {
    const invite = await addInvite();
    await assert.rejects(addInvite({ hash: invite.token_hash }), sqlError('23505'));
    for (const role of ['owner', 'admin', '']) await assert.rejects(addInvite({ role }), sqlError('23514'));
    for (const creator of [editor, viewer, outsider]) await assert.rejects(addInvite({ creator }), sqlError('23514'));
    for (const size of [0, 31, 33]) await assert.rejects(addInvite({ hash: Buffer.alloc(size) }), sqlError('23514'));
    await assert.rejects(pool.query('INSERT INTO workspace_invitations (workspace_id, token_hash, created_by) VALUES ($1, $2, $3)', [personal.id, createInvitationToken().hash, owner]), sqlError('23514'));
    await assert.rejects(pool.query('INSERT INTO workspace_invitations (workspace_id, token_hash, created_by, expires_at) VALUES ($1, $2, $3, statement_timestamp() - interval \'1 second\')', [shared.id, createInvitationToken().hash, owner]), sqlError('23514'));
  });
  await t.test('expired and revoked invitations cannot be consumed; revoking links does not remove members', async () => {
    const expired = await addInvite({ expired: true }), revoked = await addInvite();
    await pool.query('UPDATE workspace_invitations SET revoked_at = clock_timestamp() WHERE id = $1', [revoked.id]);
    for (const id of [expired.id, revoked.id]) await assert.rejects(pool.query('UPDATE workspace_invitations SET use_count = use_count + 1 WHERE id = $1', [id]), sqlError('23514'));
    await assert.rejects(pool.query('UPDATE workspace_invitations SET revoked_at = NULL WHERE id = $1', [revoked.id]), sqlError('23514'));
    assert.equal((await getWorkspaceAccess(pool, shared.id, viewer))?.role, 'viewer');
    assert.equal((await pool.query('SELECT use_count FROM workspace_invitations WHERE id = $1', [expired.id])).rows[0].use_count, 0);
  });
  await t.test('invitation uses cannot exceed bounds, reset or alter the granted role/expiry', async () => {
    const invite = await addInvite();
    await pool.query('UPDATE workspace_invitations SET use_count = use_count + 1 WHERE id = $1', [invite.id]);
    for (const count of [-1, 0, 2]) await assert.rejects(pool.query('UPDATE workspace_invitations SET use_count = $2 WHERE id = $1', [invite.id, count]), sqlError('23514'));
    await assert.rejects(pool.query("UPDATE workspace_invitations SET role = 'editor' WHERE id = $1", [invite.id]), sqlError('23514'));
    await assert.rejects(pool.query("UPDATE workspace_invitations SET expires_at = expires_at + interval '1 day' WHERE id = $1", [invite.id]), sqlError('23514'));
  });
  await t.test('two concurrent consumers cannot both consume the last invitation use', async () => {
    const invite = await addInvite();
    const results = await Promise.allSettled([1, 2].map(() => pool.query('UPDATE workspace_invitations SET use_count = use_count + 1 WHERE id = $1 RETURNING use_count', [invite.id])));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.ok(rejected && rejected.status === 'rejected'); assert.ok(sqlError('23514')(rejected.reason));
    assert.equal((await pool.query('SELECT use_count FROM workspace_invitations WHERE id = $1', [invite.id])).rows[0].use_count, 1);
  });
  await t.test('binary snapshot identity, hash, state size and monotonic sequence constraints are enforced', async () => {
    const row = (await pool.query('SELECT * FROM workspace_documents WHERE workspace_id = $1', [shared.id])).rows[0];
    assert.deepEqual(row.state, state); assert.equal(row.committed_seq, '1');
    assert.deepEqual(row.state_hash, createHash('sha256').update(state).digest());
    await assert.rejects(pool.query('INSERT INTO workspace_documents (workspace_id, state) VALUES ($1, $2)', [personal.id, state]), sqlError('23514'));
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(2097153)]) await assert.rejects(pool.query('UPDATE workspace_documents SET state = $2, committed_seq = committed_seq + 1 WHERE workspace_id = $1', [shared.id, bytes]), sqlError('23514'));
    await assert.rejects(pool.query('UPDATE workspace_documents SET state = $2 WHERE workspace_id = $1', [shared.id, Buffer.from([0, 1])]), sqlError('23514'));
    await pool.query('UPDATE workspace_documents SET state = $2, committed_seq = committed_seq + 1 WHERE workspace_id = $1', [shared.id, Buffer.from([0, 1])]);
    await pool.query('UPDATE workspace_documents SET state = $2, committed_seq = committed_seq + 1 WHERE workspace_id = $1', [shared.id, Buffer.alloc(2097152)]);
    assert.equal((await pool.query('SELECT octet_length(state) AS bytes FROM workspace_documents WHERE workspace_id = $1', [shared.id])).rows[0].bytes, 2097152);
    await assert.rejects(pool.query('UPDATE workspace_documents SET committed_seq = 0 WHERE workspace_id = $1', [shared.id]), sqlError('23514'));
    await assert.rejects(pool.query('UPDATE workspace_documents SET epoch = $2 WHERE workspace_id = $1', [shared.id, randomUUID()]), sqlError('23514'));
    await assert.rejects(pool.query('UPDATE workspace_documents SET format_version = 2 WHERE workspace_id = $1', [shared.id]), sqlError('23514'));
    await assert.rejects(pool.query('DELETE FROM workspace_documents WHERE workspace_id = $1', [shared.id]), sqlError('23514'));
  });
  await t.test('deleting a workspace cascades membership, invitations and documents without orphan state', async () => {
    await withWorkspacePermission(pool, principal(0), shared.id, 'deleteWorkspace', async client => {
      await client.query('DELETE FROM workspaces WHERE id = $1', [shared.id]);
    });
    for (const table of ['workspace_members', 'workspace_invitations', 'workspace_documents']) {
      assert.equal((await pool.query(`SELECT count(*)::int AS total FROM ${table} WHERE workspace_id = $1`, [shared.id])).rows[0].total, 0);
    }
    assert.equal((await pool.query('SELECT mode FROM workspaces WHERE id = $1', [personal.id])).rows[0].mode, 'personal');
  });
});
