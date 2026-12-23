import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { makeSignature } from 'better-auth/crypto';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { readConfig } from '../src/config.js';
import { convertWorkspace, readCollaborativeDocument } from '../src/collaboration/persistence.js';
import { defaultRealtimeLimits } from '../src/collaboration/realtime.js';
import { CollaborationProvider, type CollaborationSocket } from '../../web/src/collaboration/provider.ts';
import { PROTOCOL } from '../../web/src/collaboration/protocol.ts';
import { editText } from '../../../tests/collaboration-helpers.mts';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean, diagnostic = () => '') {
  const end = Date.now() + 15000;
  while (!predicate()) { assert.ok(Date.now() < end, 'Browser provider condition timeout ' + diagnostic()); await delay(10); }
}
function storage() { const values = new Map<string, string>(); return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } }; }

test('browser collaboration provider with authenticated PostgreSQL WebSockets', async t => {
  const database = process.env.TEST_DATABASE_URL; assert.ok(database && new URL(database).pathname.endsWith('_test'));
  const pool = createPool(database); await runMigrations(pool);
  const config = readConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: database });
  const users = Array.from({ length: 4 }, () => randomUUID()), sessions: { userId: string; sessionId: string; cookie: string }[] = [];
  for (const userId of users) {
    await pool.query('INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)', [userId, 'Provider fixture', userId + '@example.test']);
    const token = randomUUID(), sessionId = randomUUID();
    await pool.query('INSERT INTO "session" (id,token,"userId","expiresAt","updatedAt") VALUES ($1,$2,$3,now()+interval \'1 day\',now())', [sessionId, token, userId]);
    sessions.push({ userId, sessionId, cookie: 'codetogether.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, config.secret)) });
  }
  const instance = await createApp({ ...config, realtimeLimits: { ...defaultRealtimeLimits, messagesPerSecond: 1000, heartbeatMs: 10000, closeGraceMs: 20 } }, pool, false);
  await instance.app.listen({ host: '127.0.0.1', port: 0 });
  const address = instance.app.server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`, providers: CollaborationProvider[] = [], sockets: WebSocket[] = [];
  t.after(async () => {
    providers.forEach(provider => provider.destroy()); sockets.forEach(socket => socket.terminate()); await instance.app.close();
    try { await pool.query('DELETE FROM "user" WHERE id = ANY($1::uuid[])', [users]); } finally { await pool.end(); }
  });
  async function workspace() {
    const id = (await pool.query("INSERT INTO workspaces(owner_id,name,language,code,stdin) VALUES ($1,'Provider fixture','python','base','input') RETURNING id", [users[0]])).rows[0].id as string;
    await convertWorkspace(pool, sessions[0], id, 1);
    await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES ($1,$2,'editor'),($1,$3,'editor'),($1,$4,'viewer')", [id, users[1], users[2], users[3]]);
    return id;
  }
  function client(account: number, id: string, recovery = storage(), loseAck = false) {
    const sent: (string | Uint8Array)[] = []; let firstAck = loseAck;
    const provider = new CollaborationProvider({ accountId: users[account], workspaceId: id, storage: recovery, paceMs: 4, retryMs: 20, timeoutMs: 2500,
      authorize: async signal => {
        const response = await fetch(base + '/api/me', { signal, headers: { cookie: sessions[account].cookie } });
        if (response.status === 401) return { userId: '', expiresAt: 0 };
        assert.equal(response.status, 200); const body = await response.json() as { user: { id: string }; expiresAt: string };
        return { userId: body.user.id, expiresAt: Date.parse(body.expiresAt) };
      },
      connect: () => {
        const ws = new WebSocket(base.replace('http:', 'ws:') + `/api/workspaces/${id}/realtime`, PROTOCOL, { headers: { cookie: sessions[account].cookie, origin: config.origin } });
        sockets.push(ws); ws.on('error', () => {});
        const original = ws.send.bind(ws);
        ws.send = ((data: string | Uint8Array) => { sent.push(data); original(data); }) as typeof ws.send;
        if (loseAck) {
          let receiver: ((event: WebSocket.MessageEvent) => void) | null = null;
          Object.defineProperty(ws, 'onmessage', { set(value: typeof receiver) { receiver = value; }, get() { return receiver; } });
          ws.on('message', (data, binary) => {
            if (!binary && JSON.parse(data.toString()).type === 'ack' && firstAck) { firstAck = false; return; }
            receiver?.({ data: binary ? (data instanceof ArrayBuffer ? data : new Uint8Array(data as Buffer).buffer) : data.toString() } as WebSocket.MessageEvent);
          });
        }
        return ws as unknown as CollaborationSocket;
      },
    });
    providers.push(provider); provider.start(); return { provider, sent, recovery };
  }
  await t.test('three authenticated writers converge on concurrent source and stdin changes', async () => {
    const id = await workspace(), clients = [0, 1, 2].map(account => client(account, id));
    await until(() => clients.every(client => client.provider.state.canEdit));
    for (const [index, { provider }] of clients.entries()) provider.doc.transact(() => { provider.code.insert(0, `writer${index} `); provider.stdin.insert(0, `input${index} `); }, provider.localOrigin);
    await until(() => clients.every(client => client.provider.state.status === 'saved'));
    await until(() => new Set(clients.map(client => client.provider.code.toString())).size === 1 && new Set(clients.map(client => client.provider.stdin.toString())).size === 1);
    const persisted = await readCollaborativeDocument(pool, sessions[0], id);
    assert.equal(persisted.code, clients[0].provider.code.toString()); assert.equal(persisted.stdin, clients[0].provider.stdin.toString());
    clients.forEach(client => client.provider.destroy());
  });
  await t.test('viewer receives initial and remote edits without ever uploading state', async () => {
    const id = await workspace(), owner = client(0, id), viewer = client(3, id);
    await until(() => owner.provider.state.canEdit && viewer.provider.state.status === 'read-only');
    editText(owner.provider.code, 'live content', owner.provider.localOrigin);
    await until(() => viewer.provider.code.toString() === 'live content');
    assert.equal(viewer.sent.filter(frame => typeof frame !== 'string' || JSON.parse(frame).type === 'sync').length, 0); assert.equal(viewer.provider.state.canEdit, false);
    owner.provider.destroy(); viewer.provider.destroy();
  });
  await t.test('lost ACK with delivered IDLE recovers through fresh authenticated reconnect and durable replay', async () => {
    const id = await workspace(), { provider } = client(0, id, storage(), true);
    await until(() => provider.state.canEdit); editText(provider.code, 'durable despite lost ack', provider.localOrigin);
    await until(() => provider.state.status === 'saved', () => JSON.stringify(provider.state));
    assert.equal((await readCollaborativeDocument(pool, sessions[0], id)).code, 'durable despite lost ack'); assert.equal(provider.state.pending, 0); provider.destroy();
  });
  await t.test('large fragmented stdin update and local undo exclude remote changes', async () => {
    const id = await workspace(), a = client(0, id).provider, b = client(1, id).provider;
    await until(() => a.state.canEdit && b.state.canEdit);
    editText(a.stdin, 'a'.repeat(9000), a.localOrigin); await until(() => a.state.status === 'saved' && b.stdin.length === 9000);
    b.doc.transact(() => b.stdin.insert(0, 'remote '), b.localOrigin); await until(() => b.state.status === 'saved' && a.stdin.toString().startsWith('remote'));
    a.undo(); await until(() => a.state.status === 'saved' && a.stdin.toString() === b.stdin.toString() && a.stdin.toString().includes('remote ') && a.stdin.toString().includes('input') && a.stdin.length === 12);
    // Restored deleted text may anchor on either side of the concurrent insertion;
    // local undo must retain remote text and both replicas must agree.
    a.redo(); await until(() => a.state.status === 'saved' && a.stdin.toString() === b.stdin.toString() && b.stdin.toString().includes('remote ') && b.stdin.toString().includes('a'.repeat(9000))); a.destroy(); b.destroy();
  });
  await t.test('workspace isolation and immediate writer downgrade block pending upload', async () => {
    const id = await workspace(), other = await workspace(), a = client(0, id).provider, b = client(1, id).provider, isolated = client(0, other).provider;
    await until(() => [a, b, isolated].every(provider => provider.state.canEdit));
    await pool.query("UPDATE workspace_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2", [id, users[1]]);
    editText(b.code, 'must reject', b.localOrigin); await until(() => b.state.status === 'rejected');
    assert.equal((await readCollaborativeDocument(pool, sessions[0], id)).code, 'base'); assert.equal(isolated.code.toString(), 'base');
    assert.match(b.recoveryDownload()!, /must reject/); [a, b, isolated].forEach(provider => provider.destroy());
  });
  await t.test('destroy and re-create restores same-account same-epoch unacknowledged edits', async () => {
    const id = await workspace(), recovery = storage(), a = client(0, id, recovery).provider;
    await until(() => a.state.canEdit); editText(a.code, 'recover on remount', a.localOrigin); a.destroy();
    const b = client(0, id, recovery).provider; await until(() => b.state.status === 'saved');
    assert.equal(b.code.toString(), 'recover on remount'); assert.equal((await readCollaborativeDocument(pool, sessions[0], id)).code, 'recover on remount'); b.destroy();
  });
  await t.test('removed member and signed-out session cannot reconnect or upload further changes', async () => {
    const id = await workspace(), member = client(1, id).provider;
    await until(() => member.state.canEdit);
    await pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [id, users[1]]);
    editText(member.code, 'removed', member.localOrigin); await until(() => member.state.status === 'rejected'); assert.equal(member.state.canEdit, false);
    const owner = client(0, id).provider; await until(() => owner.state.canEdit);
    await pool.query('DELETE FROM "session" WHERE id=$1', [sessions[0].sessionId]);
    editText(owner.code, 'signed out', owner.localOrigin); await until(() => owner.state.status === 'rejected');
    assert.equal(owner.state.canEdit, false); assert.equal(owner.state.pending, 1); assert.equal((await pool.query('SELECT code FROM workspaces WHERE id=$1', [id])).rows[0].code, 'base'); owner.destroy(); member.destroy();
  });
});
