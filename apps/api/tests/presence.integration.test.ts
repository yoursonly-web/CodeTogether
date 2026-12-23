import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { makeSignature } from 'better-auth/crypto';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { readConfig } from '../src/config.js';
import { convertWorkspace } from '../src/collaboration/persistence.js';
import { defaultRealtimeLimits } from '../src/collaboration/realtime.js';
import { encodePresence } from '../src/collaboration/presence-protocol.js';
import { CollaborationProvider, type CollaborationSocket } from '../../web/src/collaboration/provider.ts';
import { groupParticipants } from '../../web/src/collaboration/presence.ts';
import { PROTOCOL } from '../../web/src/collaboration/protocol.ts';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean) { const end = Date.now() + 12000; while (!predicate()) { assert.ok(Date.now() < end, 'Presence condition timeout'); await pause(10); } }
const storage = () => { const map = new Map<string, string>(); return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); }, removeItem: (key: string) => { map.delete(key); } }; };
test('authenticated ephemeral workspace presence', async t => {
  const database = process.env.TEST_DATABASE_URL; assert.ok(database && new URL(database).pathname.endsWith('_test'));
  const pool = createPool(database); await runMigrations(pool);
  const config = readConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: database });
  const users = Array.from({ length: 4 }, () => randomUUID()), sessions: { userId: string; sessionId: string; cookie: string }[] = [];
  for (const [index, userId] of users.entries()) {
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified") VALUES ($1,$2,$3,true)', [userId, ['Owner <text>', 'Editor display', 'viewer@example.test', 'Other'][index], userId + '@example.test']);
    const sessionId = randomUUID(), token = randomUUID();
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","updatedAt") VALUES ($1,$2,$3,now()+interval \'1 day\',now())', [sessionId, token, userId]);
    sessions.push({ userId, sessionId, cookie: 'codetogether.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, config.secret)) });
  }
  const instance = await createApp({ ...config, realtimeLimits: { ...defaultRealtimeLimits, messagesPerSecond: 1000, closeGraceMs: 20, heartbeatMs: 10000, heartbeatTimeoutMs: 80 } }, pool, false);
  await instance.app.listen({ host: '127.0.0.1', port: 0 }); const address = instance.app.server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`, providers: CollaborationProvider[] = [], sockets: WebSocket[] = [];
  t.afterEach(() => { providers.forEach(provider => provider.destroy()); sockets.forEach(socket => socket.terminate()); });
  t.after(async () => { providers.forEach(provider => provider.destroy()); sockets.forEach(socket => socket.terminate()); await instance.app.close(); try { await pool.query('DELETE FROM "user" WHERE id=ANY($1::uuid[])', [users]); } finally { await pool.end(); } });
  async function workspace() {
    const id = (await pool.query("INSERT INTO workspaces(owner_id,name,language,code,stdin) VALUES ($1,'Presence fixture','python','hello','input') RETURNING id", [users[0]])).rows[0].id as string;
    await convertWorkspace(pool, sessions[0], id, 1);
    await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES ($1,$2,'editor'),($1,$3,'viewer')", [id, users[1], users[2]]); return id;
  }
  function connect(account: number, id: string, autoPong = true) {
    const ws = new WebSocket(base.replace('http:', 'ws:') + `/api/workspaces/${id}/realtime`, PROTOCOL, { headers: { cookie: sessions[account].cookie, origin: config.origin }, autoPong });
    ws.on('error', () => {}); sockets.push(ws); return ws;
  }
  function client(account: number, id: string) {
    let lastSocket: WebSocket;
    const provider = new CollaborationProvider({ accountId: users[account], workspaceId: id, storage: storage(), paceMs: 4, retryMs: 30,
      authorize: async () => ({ userId: users[account], expiresAt: Date.now() + 100000 }), connect: () => { lastSocket = connect(account, id); return lastSocket as unknown as CollaborationSocket; } });
    providers.push(provider); provider.start(); return { provider, socket: () => lastSocket };
  }
  async function raw(account: number, id: string, optIn = true, autoPong = true) {
    const ws = connect(account, id, autoPong), messages: Record<string, any>[] = []; let closed: number | undefined;
    ws.on('message', (data, binary) => { if (!binary) messages.push(JSON.parse(data.toString())); }); ws.on('close', code => { closed = code; }); await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', accountId: users[account], ...(optIn ? { presence: 1 } : {}) }));
    await until(() => messages.some(message => message.type === 'idle'));
    const ownId = messages.find(message => message.type === 'presence-ready')?.clientId as number;
    messages.splice(0); return { ws, ownId, messages, closed: () => closed, send: async (data: object) => { ws.send(JSON.stringify(data)); await until(() => closed !== undefined || messages.some(message => message.type === 'idle')); messages.splice(0); } };
  }
  function message(id: number, clock = 1, state: unknown = { cursor: null }) { return { type: 'awareness', data: Buffer.from(encodePresence([{ clientId: id, clock, state }])).toString('base64') }; }
  async function persisted(id: string) { return (await pool.query('SELECT encode(state,\'hex\') AS state, committed_seq::text AS sequence FROM workspace_documents WHERE workspace_id=$1', [id])).rows[0]; }
  await t.test('three users see server-derived identities, viewer presence and relative selections during concurrent edits', async () => {
    const id = await workspace(), clients = [0, 1, 2].map(account => client(account, id));
    await until(() => clients.every(item => item.provider.presence.participants.length === 3));
    const before = await persisted(id), owner = clients[0].provider, editor = clients[1].provider, viewer = clients[2].provider;
    assert.equal(viewer.state.canEdit, false); assert.deepEqual(owner.presence.participants.map(participant => participant.user.role).sort(), ['editor', 'owner', 'viewer']);
    assert.ok(owner.presence.participants.some(participant => participant.user.name === 'Participant')); assert.ok(!JSON.stringify(owner.presence.participants).includes('@'));
    const position = Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(viewer.code, 2))).toString('base64');
    viewer.presence.setCursor({ field: 'code', anchor: position, head: Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(viewer.code, 4))).toString('base64') });
    await until(() => owner.presence.participants.some(participant => participant.user.role === 'viewer' && participant.cursor !== null));
    assert.deepEqual(await persisted(id), before); assert.equal(viewer.state.pending, 0);
    owner.doc.transact(() => owner.code.insert(0, 'A'), owner.localOrigin); editor.doc.transact(() => editor.code.insert(0, 'B'), editor.localOrigin);
    await until(() => owner.state.pending === 0 && editor.state.pending === 0 && owner.code.toString() === viewer.code.toString());
    const remote = owner.presence.participants.find(participant => participant.user.role === 'viewer')!;
    assert.equal(Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from(remote.cursor!.anchor, 'base64')), owner.doc)?.index, 4);
    assert.equal(viewer.state.canEdit, false); clients.forEach(item => item.provider.destroy());
  });
  await t.test('multiple tabs share a stable account color/group but have separate server-owned cursor IDs', async () => {
    const id = await workspace(), a = client(0, id), b = client(0, id), c = client(1, id);
    await until(() => c.provider.presence.participants.length === 3);
    const tabs = c.provider.presence.participants.filter(item => item.user.id === users[0]);
    assert.equal(tabs.length, 2); assert.notEqual(tabs[0].clientId, tabs[1].clientId); assert.notEqual(tabs[0].user.connectionId, tabs[1].user.connectionId); assert.equal(tabs[0].user.color, tabs[1].user.color);
    assert.equal(groupParticipants(c.provider.presence.participants).find(item => item.user.id === users[0])?.connections, 2);
    a.provider.destroy(); await until(() => c.provider.presence.participants.length === 2); b.provider.destroy(); c.provider.destroy();
  });
  await t.test('identity spoofing, other-tab updates, role/color overrides and batched identities are rejected', async () => {
    const id = await workspace(), observer = client(0, id); await until(() => observer.provider.presence.clientId > 0);
    const before = await persisted(id);
    for (const attack of ['foreign', 'identity', 'batch']) {
      const attacker = await raw(1, id);
      const data = attack === 'foreign' ? message(observer.provider.presence.clientId) : attack === 'identity' ? message(attacker.ownId, 1, { cursor: null, user: { id: users[0], role: 'owner', color: 0 } })
        : { type: 'awareness', data: Buffer.from(encodePresence([{ clientId: attacker.ownId, clock: 1, state: { cursor: null } }, { clientId: observer.provider.presence.clientId, clock: 1, state: null }])).toString('base64') };
      await attacker.send(data); await until(() => attacker.closed() !== undefined); assert.equal(attacker.closed(), 1008);
    }
    assert.deepEqual(await persisted(id), before); observer.provider.destroy();
  });
  await t.test('malformed and oversized presence is rejected; awareness-specific flooding closes safely', async () => {
    const id = await workspace(), before = await persisted(id);
    for (const data of ['!!!', 'x'.repeat(600), Buffer.from([1, 3]).toString('base64')]) { const attacker = await raw(1, id); await attacker.send({ type: 'awareness', data }); await until(() => attacker.closed() !== undefined); assert.equal(attacker.closed(), 1008); }
    const flood = await raw(1, id); for (let i = 1; i < 10 && flood.closed() === undefined; i++) await flood.send(message(flood.ownId, i));
    await until(() => flood.closed() !== undefined); assert.equal(flood.closed(), 4429); assert.deepEqual(await persisted(id), before);
  });
  await t.test('workspace/legacy isolation and duplicate clocks do not mutate persistence', async () => {
    const id = await workspace(), other = await workspace(), a = client(0, id), isolated = client(0, other);
    await until(() => a.provider.presence.participants.length === 1 && isolated.provider.presence.participants.length === 1);
    const legacy = await raw(1, id, false); assert.equal(legacy.ownId, undefined); await pause(300); assert.equal(legacy.messages.some(value => value.type.startsWith('presence') || value.type === 'awareness'), false);
    const member = await raw(1, id), before = await persisted(id); await member.send(message(member.ownId)); await member.send(message(member.ownId));
    await until(() => a.provider.presence.participants.length === 2); assert.equal(isolated.provider.presence.participants.length, 1); assert.deepEqual(await persisted(id), before);
    await legacy.send(message(member.ownId)); await until(() => legacy.closed() !== undefined); assert.equal(legacy.closed(), 1008);
    member.ws.close(); a.provider.destroy(); isolated.provider.destroy();
  });
  await t.test('role changes, removal, session logout and reconnect update the roster without stale IDs', async () => {
    const id = await workspace(), a = client(0, id), b = client(1, id);
    await until(() => a.provider.presence.participants.length === 2); const oldId = b.provider.presence.clientId;
    b.socket().terminate(); await until(() => b.provider.presence.clientId > 0 && b.provider.presence.clientId !== oldId && a.provider.presence.participants.length === 2
      && a.provider.presence.participants.every(item => item.clientId !== oldId));
    assert.ok(a.provider.presence.participants.every(item => item.clientId !== oldId));
    await pool.query("UPDATE workspace_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2", [id, users[1]]); await instance.realtime.revalidateWorkspace(id);
    await until(() => a.provider.presence.participants.some(item => item.user.id === users[1] && item.user.role === 'viewer') && !b.provider.state.canEdit); assert.equal(b.provider.state.canEdit, false);
    await pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [id, users[1]]); await instance.realtime.revalidateWorkspace(id);
    await until(() => a.provider.presence.participants.length === 1 && b.provider.presence.participants.length === 0); assert.equal(b.provider.presence.participants.length, 0);
    const c = client(2, id); await until(() => a.provider.presence.participants.length === 2); instance.realtime.closeSession(sessions[2].sessionId);
    await until(() => a.provider.presence.participants.length === 1 && c.provider.presence.participants.length === 0); assert.equal(c.provider.presence.participants.length, 0); a.provider.destroy(); b.provider.destroy(); c.provider.destroy();
  });
  await t.test('heartbeat timeout and switching/unmounting remove presence and release all room metadata', async () => {
    const id = await workspace(), observer = client(0, id), silent = await raw(1, id, true, false);
    await until(() => observer.provider.presence.participants.length === 2); await instance.realtime.tick(); await pause(100); await instance.realtime.tick();
    await until(() => silent.closed() !== undefined); assert.equal(silent.closed(), 4408); await until(() => observer.provider.presence.participants.length === 1);
    observer.provider.destroy(); await until(() => instance.realtime.presence.participantCount === 0 && instance.realtime.presence.roomCount === 0); assert.equal(instance.realtime.presence.metadataCount, 0);
  });
});
