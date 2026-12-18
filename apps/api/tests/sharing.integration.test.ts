import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { makeSignature } from 'better-auth/crypto';
import { createApp, safeRequestLog } from '../src/app.js';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { readConfig } from '../src/config.js';
import { hashInvitationToken } from '../src/collaboration/invitation-tokens.js';

test('workspace sharing APIs enforce transactional invitation and membership boundaries', async t => {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database); assert.ok(new URL(database).pathname.endsWith('_test'));
  const pool = createPool(database);
  await runMigrations(pool);
  const config = readConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: database });
  const { app } = await createApp(config, pool, false);
  const users = Array.from({ length: 5 }, () => randomUUID());
  const cookies: string[] = [];
  t.after(async () => {
    await app.close();
    try { await pool.query('DELETE FROM "user" WHERE id = ANY($1::uuid[])', [users]); }
    finally { await pool.end(); }
  });
  for (const id of users) {
    await pool.query('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [id, 'Sharing test', id + '@example.test']);
    const token = randomUUID();
    await pool.query('INSERT INTO "session" (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() + interval \'1 day\', now())', [randomUUID(), token, id]);
    cookies.push('codetogether.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, config.secret)));
  }
  // Schema fixture only: no production API seeds opaque placeholder snapshots.
  async function shared(owner = users[0]) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const id = (await client.query("INSERT INTO workspaces (owner_id, name, language, mode) VALUES ($1, 'Shared API fixture', 'python', 'collaborative') RETURNING id", [owner])).rows[0].id;
      await client.query('INSERT INTO workspace_documents (workspace_id, state) VALUES ($1, $2)', [id, Buffer.from([0, 0])]);
      await client.query('COMMIT'); return id;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  const id = await shared();
  await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')", [id, users[1], users[2]]);
  const send = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object, account = 0, origin: string | null = config.origin) => app.inject({ method, url: path,
    headers: { ...(account >= 0 ? { cookie: cookies[account] } : {}), ...(origin ? { origin } : {}) }, ...(payload === undefined ? {} : { payload }) });
  const invites = '/api/workspaces/' + id + '/invitations';
  const members = '/api/workspaces/' + id + '/members';
  async function create(extra = {}, target = id) {
    const response = await send('POST', `/api/workspaces/${target}/invitations`, extra);
    assert.equal(response.statusCode, 201, response.body); return response.json();
  }
  const join = (token: string, account = 3) => send('POST', '/api/invitations/join', { token }, account);

  await t.test('all sharing endpoints require authentication, trusted write origin and matching account preconditions', async () => {
    for (const [method, path, body] of [
      ['GET', '/api/collaborative-workspaces', undefined], ['GET', members, undefined], ['GET', invites, undefined],
      ['POST', invites, {}], ['POST', '/api/invitations/join', { token: 'a'.repeat(43) }],
      ['DELETE', invites + '/' + randomUUID(), undefined], ['PATCH', members + '/' + users[1], { role: 'viewer' }], ['DELETE', members + '/' + users[1], undefined],
      ['POST', '/api/workspaces/' + id + '/collaboration', { version: 1 }],
    ] as const) assert.equal((await send(method, path, body, -1)).statusCode, 401);
    for (const origin of [null, 'https://evil.example']) {
      assert.equal((await send('POST', invites, {}, 0, origin)).statusCode, 403);
      assert.equal((await send('POST', '/api/invitations/join', { token: 'a'.repeat(43) }, 3, origin)).statusCode, 403);
      assert.equal((await send('PATCH', members + '/' + users[1], { role: 'viewer' }, 0, origin)).statusCode, 403);
    }
    assert.equal((await app.inject({ url: '/api/collaborative-workspaces', headers: { cookie: cookies[0], 'x-workspace-account-id': users[1] } })).statusCode, 401);
    assert.equal((await send('POST', invites, {}, -1)).statusCode, 401);
  });
  await t.test('only the owner can create/list/revoke invitations; outsiders receive indistinguishable 404s', async () => {
    for (const account of [1, 2, 3]) {
      for (const method of ['POST', 'GET', 'DELETE'] as const) {
        const response = await send(method, method === 'DELETE' ? invites + '/' + randomUUID() : invites, method === 'POST' ? {} : undefined, account);
        assert.equal(response.statusCode, account === 3 ? 404 : 403);
      }
    }
    assert.equal((await send('GET', '/api/workspaces/' + randomUUID() + '/invitations', undefined, 3)).statusCode, 404);
  });
  await t.test('creation returns the only raw-token response; persistence and listings contain only safe metadata', async () => {
    const grant = await create();
    assert.equal(grant.invitation.role, 'viewer'); assert.equal(grant.invitation.maxUses, 1);
    assert.equal(Date.parse(grant.invitation.expiresAt) - Date.parse(grant.invitation.createdAt), 86400000);
    const stored = (await pool.query('SELECT token_hash FROM workspace_invitations WHERE id = $1', [grant.invitation.id])).rows[0];
    assert.deepEqual(stored.token_hash, hashInvitationToken(grant.token));
    const listed = await send('GET', invites); assert.equal(listed.statusCode, 200);
    assert.ok(!listed.body.includes(grant.token)); assert.ok(!listed.body.includes('token_hash'));
    assert.ok(!JSON.stringify(safeRequestLog({ id: 'test', method: 'POST', url: '/api/invitations/join?token=' + grant.token })).includes(grant.token));
    assert.ok(!JSON.stringify(safeRequestLog({ id: 'test', method: 'GET', url: '/api/invitations/' + grant.token })).includes(grant.token));
    assert.equal(listed.headers['cache-control'], 'no-store');
  });
  await t.test('invalid role, identifiers, extra identity fields, TTL/use bounds and oversized bodies are rejected', async () => {
    for (const body of [{ role: 'owner' }, { role: 'admin' }, { role: null }, { maxUses: null }, { expiresInSeconds: null }, { ownerId: users[3] }, { expiresInSeconds: 0 }, { expiresInSeconds: 604801 }, { maxUses: 101 }, { maxUses: 0 }, { expiresInSeconds: '3600' }]) {
      assert.equal((await send('POST', invites, body)).statusCode, 400);
    }
    assert.equal((await send('POST', '/api/workspaces/not-uuid/invitations', {})).statusCode, 400);
    assert.equal((await send('POST', '/api/invitations/join', { token: 'invalid', role: 'owner' }, 3)).statusCode, 400);
    assert.equal((await send('POST', invites, { role: 'x'.repeat(5000) })).statusCode, 413);
  });
  await t.test('invitation lists paginate without exposing tokens and reject invalid pagination', async () => {
    await create(); await create();
    const first = await send('GET', invites + '?limit=1');
    assert.equal(first.statusCode, 200); assert.equal(first.json().invitations.length, 1); assert.equal(first.json().nextOffset, 1);
    const second = await send('GET', invites + '?limit=1&offset=1');
    assert.notEqual(first.json().invitations[0].id, second.json().invitations[0].id);
    for (const query of ['limit=0', 'limit=101', 'offset=-1', 'offset=word', 'token=secret']) {
      assert.equal((await send('GET', invites + '?' + query)).statusCode, 400);
    }
  });
  await t.test('forged and expired session cookies cannot read or mutate sharing state', async () => {
    const expiredToken = randomUUID();
    await pool.query('INSERT INTO "session" (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() - interval \'1 day\', now())', [randomUUID(), expiredToken, users[4]]);
    const expiredCookie = 'codetogether.session_token=' + encodeURIComponent(expiredToken + '.' + await makeSignature(expiredToken, config.secret));
    for (const cookie of ['codetogether.session_token=forged.invalid', expiredCookie]) {
      for (const method of ['GET', 'POST'] as const) {
        const result = await app.inject({ method, url: invites, headers: { cookie, origin: config.origin }, ...(method === 'POST' ? { payload: {} } : {}) });
        assert.equal(result.statusCode, 401);
      }
    }
  });
  await t.test('valid acceptance creates exactly one membership and duplicate acceptance is idempotent', async () => {
    const grant = await create({ role: 'editor' });
    const first = await join(grant.token); assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), { workspaceId: id, role: 'editor', alreadyMember: false });
    const second = await join(grant.token); assert.equal(second.statusCode, 200);
    assert.equal(second.json().alreadyMember, true);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [id, users[3]])).rows[0].count, 1);
    assert.equal((await pool.query('SELECT use_count FROM workspace_invitations WHERE id = $1', [grant.invitation.id])).rows[0].use_count, 1);
    assert.ok(!first.body.includes(grant.token));
  });
  await t.test('another invitation cannot promote an existing viewer or create an owner membership', async () => {
    const grant = await create({ role: 'editor' });
    const response = await join(grant.token, 2); assert.equal(response.statusCode, 200); assert.equal(response.json().role, 'viewer');
    const owner = await join(grant.token, 0); assert.equal(owner.json().role, 'owner');
    assert.equal((await pool.query('SELECT use_count FROM workspace_invitations WHERE id = $1', [grant.invitation.id])).rows[0].use_count, 0);
  });
  await t.test('expired, revoked and exhausted invitations reject new joins without adding members', async () => {
    const revoked = await create();
    assert.equal((await send('DELETE', invites + '/' + revoked.invitation.id)).statusCode, 204);
    assert.equal((await send('DELETE', invites + '/' + revoked.invitation.id)).statusCode, 204);
    assert.equal((await join(revoked.token, 4)).statusCode, 404);
    const expired = await create();
    // The immutable grant cannot be rewritten: insert a historical expired fixture.
    const hash = hashInvitationToken(expired.token)!;
    await pool.query('DELETE FROM workspace_invitations WHERE id = $1', [expired.invitation.id]);
    await pool.query("INSERT INTO workspace_invitations (workspace_id, token_hash, created_by, created_at, expires_at) VALUES ($1, $2, $3, now() - interval '2 days', now() - interval '1 day')", [id, hash, users[0]]);
    assert.equal((await join(expired.token, 4)).statusCode, 404);
    const exhausted = await create(); await join(exhausted.token, 0); // owner never consumes
    await pool.query('UPDATE workspace_invitations SET use_count = 1 WHERE id = $1', [exhausted.invitation.id]);
    assert.equal((await join(exhausted.token, 4)).statusCode, 404);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [id, users[4]])).rows[0].count, 0);
  });
  await t.test('members can see names/roles without emails but only owners can modify or remove members', async () => {
    for (const account of [0, 1, 2]) {
      const response = await send('GET', members, undefined, account); assert.equal(response.statusCode, 200);
      assert.ok(response.json().members.some((member: { role: string }) => member.role === 'owner'));
      assert.ok(!response.body.includes('@example.test'));
    }
    for (const account of [1, 2, 4]) for (const method of ['PATCH', 'DELETE'] as const) {
      assert.equal((await send(method, members + '/' + users[3], method === 'PATCH' ? { role: 'viewer' } : undefined, account)).statusCode, account === 4 ? 404 : 403);
    }
    assert.equal((await send('PATCH', members + '/' + users[0], { role: 'viewer' })).statusCode, 409);
    assert.equal((await send('DELETE', members + '/' + users[0])).statusCode, 409);
    assert.equal((await send('PATCH', members + '/' + users[1], { role: 'owner' })).statusCode, 400);
  });
  await t.test('owner role changes update permissions; member removal and invitation revocation remain separate', async () => {
    assert.equal((await send('PATCH', members + '/' + users[3], { role: 'viewer' })).statusCode, 204);
    assert.equal((await send('GET', members, undefined, 3)).json().members.find((member: { userId: string }) => member.userId === users[3]).role, 'viewer');
    const grant = await create({ maxUses: 2 });
    assert.equal((await send('DELETE', invites + '/' + grant.invitation.id)).statusCode, 204);
    assert.equal((await send('GET', members, undefined, 3)).statusCode, 200);
    const open = await create();
    assert.equal((await send('DELETE', members + '/' + users[3])).statusCode, 204);
    assert.equal((await send('GET', members, undefined, 3)).statusCode, 404);
    assert.equal((await join(open.token, 3)).statusCode, 200); // removal is not a ban
  });
  await t.test('shared discovery is account-scoped and stays outside personal autosave discovery', async () => {
    const foreign = await shared(users[4]);
    for (const account of [0, 1, 2, 3]) {
      const response = await send('GET', '/api/collaborative-workspaces', undefined, account);
      assert.equal(response.statusCode, 200); assert.ok(!response.body.includes(foreign));
      assert.equal(response.json().workspaces.find((workspace: { id: string }) => workspace.id === id).role, ['owner', 'editor', 'viewer', 'viewer'][account]);
      assert.ok(!response.body.includes('token')); assert.ok(!response.body.includes('stdin'));
      assert.ok(!(await send('GET', '/api/workspaces', undefined, account)).body.includes(id));
    }
    assert.ok(!(await send('GET', '/api/collaborative-workspaces', undefined, 4)).body.includes(id));
    assert.equal((await send('DELETE', '/api/workspaces/' + foreign + '/invitations/' + randomUUID())).statusCode, 404);
  });
  await t.test('conversion validates owner/version, preserves content and blocks later personal autosave', async () => {
    const created = await send('POST', '/api/workspaces', { name: 'Still personal', language: 'python', code: 'print(42)', stdin: 'input' });
    const personal = created.json().workspace;
    const path = '/api/workspaces/' + personal.id + '/collaboration';
    assert.equal((await send('POST', path, { version: 1 }, 1)).statusCode, 404);
    assert.equal((await send('POST', path, { version: 2 })).statusCode, 409);
    const converted = await send('POST', path, { version: 1 }); assert.equal(converted.statusCode, 200, converted.body);
    assert.equal(converted.json().version, 2);
    const saved = (await pool.query('SELECT code, stdin, mode FROM workspaces WHERE id = $1', [personal.id])).rows[0];
    assert.deepEqual(saved, { code: personal.code, stdin: personal.stdin, mode: 'collaborative' });
    assert.equal((await send('PATCH', '/api/workspaces/' + personal.id, { version: 1, code: 'saved normally' })).statusCode, 409);
  });
  await t.test('simultaneous joins by one user create one row and consume one use', async () => {
    const target = await shared(); const grant = await create({ maxUses: 2 }, target);
    const responses = await Promise.all([join(grant.token, 3), join(grant.token, 3)]);
    assert.deepEqual(responses.map(response => response.statusCode), [200, 200]);
    assert.deepEqual(responses.map(response => response.json().alreadyMember).sort(), [false, true]);
    assert.equal((await pool.query('SELECT use_count FROM workspace_invitations WHERE id = $1', [grant.invitation.id])).rows[0].use_count, 1);
  });
  await t.test('two users racing the final use produce one member; join/revoke has a consistent serialized outcome', async () => {
    const target = await shared(); const grant = await create({}, target);
    const responses = await Promise.all([join(grant.token, 3), join(grant.token, 4)]);
    assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 404]);
    const raceTarget = await shared(), race = await create({}, raceTarget);
    const [accept, revoke] = await Promise.all([join(race.token, 4), send('DELETE', `/api/workspaces/${raceTarget}/invitations/${race.invitation.id}`)]);
    assert.equal(revoke.statusCode, 204); assert.ok([200, 404].includes(accept.statusCode));
    const count = (await pool.query('SELECT count(*)::int AS count FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [raceTarget, users[4]])).rows[0].count;
    assert.equal(count, accept.statusCode === 200 ? 1 : 0);
    assert.equal((await join(race.token, 4)).statusCode, 404);
  });
  await t.test('deleting multiple owners with cross-workspace memberships cascades without foreign-key failures', async () => {
    const owners = [randomUUID(), randomUUID()]; users.push(...owners);
    for (const user of owners) await pool.query('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [user, 'Sharing test', user + '@example.test']);
    const first = await shared(owners[0]), second = await shared(owners[1]);
    await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer'), ($3, $4, 'editor')", [first, owners[1], second, owners[0]]);
    await pool.query('DELETE FROM "user" WHERE id = ANY($1::uuid[])', [owners]);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM workspaces WHERE id = ANY($1::uuid[])', [[first, second]])).rows[0].count, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM workspace_members WHERE workspace_id = ANY($1::uuid[])', [[first, second]])).rows[0].count, 0);
  });
});
