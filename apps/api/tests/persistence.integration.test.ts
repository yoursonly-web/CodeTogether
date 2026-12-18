import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { convertWorkspace, persistDocumentUpdate, readCollaborativeDocument } from '../src/collaboration/persistence.js';
import { defaultDocumentLimits, DocumentValidator, reconstructDocument } from '../src/collaboration/documents.js';

test('durable Yjs persistence and owner conversion', async t => {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database && new URL(database).pathname.endsWith('_test'));
  const pool = createPool(database); await runMigrations(pool);
  const users = Array.from({ length: 4 }, () => randomUUID());
  const sessions = users.map(userId => ({ userId, sessionId: randomUUID() }));
  t.after(async () => {
    try { await pool.query('DELETE FROM "user" WHERE id = ANY($1::uuid[])', [users]); }
    finally { await pool.end(); }
  });
  for (const session of sessions) {
    await pool.query('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [session.userId, 'Persistence test', session.userId + '@example.test']);
    await pool.query('INSERT INTO "session" (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() + interval \'1 day\', now())', [session.sessionId, randomUUID(), session.userId]);
  }
  async function personal(code = 'print("नमस्ते🙂")\r\n', stdin = '42\n🙂') {
    return (await pool.query("INSERT INTO workspaces (owner_id, name, language, code, stdin) VALUES ($1, 'Preserved metadata', 'python', $2, $3) RETURNING *", [users[0], code, stdin])).rows[0];
  }
  function faultPool(intercept: (sql: string) => Promise<void>): Pool {
    return new Proxy(pool, { get(target, key) {
      if (key === 'connect') return async () => {
        const client = await target.connect();
        return new Proxy(client, { get(inner, prop) {
          if (prop === 'query') return async (sql: string, values?: unknown[]) => { await intercept(sql); return inner.query(sql, values); };
          const value = Reflect.get(inner, prop); return typeof value === 'function' ? value.bind(inner) : value;
        } }) as PoolClient;
      };
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    } });
  }
  const row = await personal();
  let epoch = '';
  const change = async (code: string, stdin?: string) => {
    const snapshot = await readCollaborativeDocument(pool, sessions[0], row.id);
    const doc = new Y.Doc({ gc: false }); Y.applyUpdate(doc, snapshot.state);
    const vector = Y.encodeStateVector(doc);
    doc.getText('code').insert(doc.getText('code').length, code);
    if (stdin !== undefined) doc.getText('stdin').insert(0, stdin);
    const update = Y.encodeStateAsUpdate(doc, vector); doc.destroy(); return update;
  };
  await t.test('owner conversion preserves identity, ownership, metadata, source and stdin', async () => {
    const result = await convertWorkspace(pool, sessions[0], row.id, 1); epoch = result.epoch;
    assert.equal(result.version, 2); assert.equal(result.sequence, '0');
    const after = (await pool.query('SELECT * FROM workspaces WHERE id = $1', [row.id])).rows[0];
    for (const key of ['id', 'owner_id', 'name', 'language', 'code', 'stdin', 'created_at', 'updated_at']) assert.deepEqual(after[key], row[key]);
    assert.equal(after.mode, 'collaborative');
    const snapshot = await readCollaborativeDocument(pool, sessions[0], row.id);
    assert.equal(snapshot.code, row.code); assert.equal(snapshot.stdin, row.stdin);
  });
  await t.test('stale, unauthorized and already-converted requests never change personal/shared state', async () => {
    const other = await personal();
    for (const principal of [null, sessions[1]]) await assert.rejects(convertWorkspace(pool, principal, other.id, 1));
    await assert.rejects(convertWorkspace(pool, sessions[0], other.id, 2), /VERSION_CONFLICT/);
    await assert.rejects(convertWorkspace(pool, sessions[0], row.id, 1), /ALREADY_COLLABORATIVE/);
    assert.equal((await pool.query('SELECT mode FROM workspaces WHERE id = $1', [other.id])).rows[0].mode, 'personal');
  });
  await t.test('concurrent conversion has one winner and one initial snapshot', async () => {
    const other = await personal();
    const results = await Promise.allSettled([1, 2].map(() => convertWorkspace(pool, sessions[0], other.id, 1)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM workspace_documents WHERE workspace_id = $1', [other.id])).rows[0].count, 1);
    assert.equal((await pool.query('SELECT version FROM workspaces WHERE id = $1', [other.id])).rows[0].version, 2);
  });
  await t.test('validation or database failures roll conversion back completely', async () => {
    const other = await personal('x'.repeat(2048));
    await assert.rejects(convertWorkspace(pool, sessions[0], other.id, 1, { ...defaultDocumentLimits, maxSnapshotBytes: 1024 }));
    const failing = faultPool(async sql => { if (sql.startsWith('INSERT INTO workspace_documents')) throw Error('injected insert failure'); });
    await assert.rejects(convertWorkspace(failing, sessions[0], other.id, 1), /injected insert failure/);
    const after = (await pool.query('SELECT * FROM workspaces WHERE id = $1', [other.id])).rows[0];
    assert.deepEqual(after, other);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM workspace_documents WHERE workspace_id = $1', [other.id])).rows[0].count, 0);
  });
  await t.test('owner/editor updates atomically persist binary state and both text projections', async () => {
    await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')", [row.id, users[1], users[2]]);
    const update = await change('\n# edited', 'prefix ');
    const ack = await persistDocumentUpdate(pool, sessions[1], row.id, epoch, update);
    assert.equal(ack.sequence, '1'); assert.equal(ack.updateHash.length, 64);
    const snapshot = await readCollaborativeDocument(pool, sessions[2], row.id);
    assert.equal(snapshot.code, row.code + '\n# edited'); assert.equal(snapshot.stdin, 'prefix ' + row.stdin);
    assert.deepEqual(snapshot.state, ack.state);
    // The internal writer's transaction-local guard cannot authorize later SQL.
    await assert.rejects(pool.query("UPDATE workspaces SET code = 'legacy overwrite' WHERE id = $1", [row.id]));
  });
  await t.test('viewer, nonmember, guest, expired-session and wrong-epoch updates cannot persist', async () => {
    const update = await change('unauthorized');
    for (const principal of [sessions[2], sessions[3], null]) await assert.rejects(persistDocumentUpdate(pool, principal, row.id, epoch, update));
    await pool.query('UPDATE "session" SET "expiresAt" = now() - interval \'1 day\' WHERE id = $1', [sessions[3].sessionId]);
    await assert.rejects(persistDocumentUpdate(pool, sessions[3], row.id, epoch, update));
    await assert.rejects(persistDocumentUpdate(pool, sessions[0], row.id, randomUUID(), update), /EPOCH_CONFLICT/);
    assert.equal((await readCollaborativeDocument(pool, sessions[0], row.id)).sequence, '1');
  });
  await t.test('malformed, oversize and merged text-limit updates leave binary state and text unchanged', async () => {
    const before = await readCollaborativeDocument(pool, sessions[0], row.id);
    for (const update of [new Uint8Array([255]), new Uint8Array(524289), await change('x'.repeat(65536))]) await assert.rejects(persistDocumentUpdate(pool, sessions[0], row.id, epoch, update));
    const after = await readCollaborativeDocument(pool, sessions[0], row.id); assert.deepEqual(after, before);
  });
  await t.test('failed persistence or failed COMMIT returns no acknowledgement and rolls back state', async () => {
    const before = await readCollaborativeDocument(pool, sessions[0], row.id);
    const update = await change('rollback');
    for (const prefix of ['SELECT persist_workspace_document', 'COMMIT']) {
      const failing = faultPool(async sql => { if (sql.startsWith(prefix)) throw Error('injected database failure'); });
      await assert.rejects(persistDocumentUpdate(failing, sessions[0], row.id, epoch, update), /injected database failure/);
      assert.deepEqual(await readCollaborativeDocument(pool, sessions[0], row.id), before);
    }
  });
  await t.test('actual worker crashes, timeouts and OOM cannot acknowledge or change authoritative state', async () => {
    const before = await readCollaborativeDocument(pool, sessions[0], row.id);
    const update = await change('must not persist');
    const validator = new DocumentValidator(new URL('./fixtures/validation-worker.mjs', import.meta.url));
    for (const code of ['throw', 'hang', 'memory']) {
      let acknowledged = false;
      const limits = { ...defaultDocumentLimits, timeoutMs: code === 'hang' ? 100 : 5000 };
      await assert.rejects(persistDocumentUpdate(pool, sessions[0], row.id, epoch, update, limits, {
        reconstructDocument,
        validateDocumentUpdate: () => validator.validate({ kind: 'initialize', code, stdin: '' }, limits),
      }).then(result => { acknowledged = true; return result; }));
      assert.equal(acknowledged, false); assert.equal(validator.activeWorkers, 0);
      assert.deepEqual(await readCollaborativeDocument(pool, sessions[0], row.id), before);
    }
  });
  await t.test('SQL projection failure rolls binary sequence back in the same transaction', async () => {
    const before = await readCollaborativeDocument(pool, sessions[0], row.id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(client.query('SELECT persist_workspace_document($1, $2, $3, $4, $5, $6)', [row.id, epoch, before.sequence, Buffer.from(before.state), 'x'.repeat(65537), before.stdin]));
      await client.query('ROLLBACK');
    } finally { client.release(); }
    assert.deepEqual(await readCollaborativeDocument(pool, sessions[0], row.id), before);
  });
  await t.test('acknowledgement is unavailable before COMMIT, then survives a new database pool', async () => {
    let release!: () => void, ready!: () => void;
    const blocked = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const proxy = faultPool(async sql => { if (sql === 'COMMIT') { ready(); await gate; } });
    const before = await readCollaborativeDocument(pool, sessions[0], row.id);
    const update = await change('\n# durable'); let acknowledged = false;
    const pending = persistDocumentUpdate(proxy, sessions[0], row.id, epoch, update).then(result => { acknowledged = true; return result; });
    try {
      await blocked; assert.equal(acknowledged, false);
      const committed = (await pool.query('SELECT committed_seq::text AS sequence FROM workspace_documents WHERE workspace_id = $1', [row.id])).rows[0];
      assert.equal(committed.sequence, before.sequence);
    } finally { release(); }
    const ack = await pending; assert.equal(acknowledged, true);
    const restarted = createPool(database!);
    try { const restored = await readCollaborativeDocument(restarted, sessions[0], row.id); assert.deepEqual(restored.state, ack.state); assert.ok(restored.code.endsWith('# durable')); }
    finally { await restarted.end(); }
  });
  await t.test('duplicate/delete-only and simultaneous updates preserve CRDT convergence', async () => {
    const one = await change('\nA'), two = await change('\nB');
    const results = await Promise.all([one, two].map(update => persistDocumentUpdate(pool, sessions[0], row.id, epoch, update)));
    assert.notEqual(results[0].sequence, results[1].sequence);
    await persistDocumentUpdate(pool, sessions[0], row.id, epoch, one);
    const before = await readCollaborativeDocument(pool, sessions[0], row.id);
    assert.ok(before.code.includes('\nA') && before.code.includes('\nB'));
    const doc = new Y.Doc(); Y.applyUpdate(doc, before.state); const vector = Y.encodeStateVector(doc);
    doc.getText('code').delete(0, doc.getText('code').length);
    await persistDocumentUpdate(pool, sessions[0], row.id, epoch, Y.encodeStateAsUpdate(doc, vector)); doc.destroy();
    assert.equal((await readCollaborativeDocument(pool, sessions[0], row.id)).code, '');
  });
  await t.test('member revocation blocks further internal writes and SQL CAS rejects stale sequence', async () => {
    await pool.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [row.id, users[1]]);
    await assert.rejects(persistDocumentUpdate(pool, sessions[1], row.id, epoch, new Uint8Array([0, 0])));
    const snapshot = await readCollaborativeDocument(pool, sessions[0], row.id);
    await assert.rejects(pool.query('SELECT persist_workspace_document($1, $2, $3, $4, $5, $6)', [row.id, epoch, '0', Buffer.from(snapshot.state), snapshot.code, snapshot.stdin]));
  });
});
