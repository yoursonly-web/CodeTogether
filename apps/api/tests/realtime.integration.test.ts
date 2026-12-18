import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import WebSocket from 'ws';
import { makeSignature } from 'better-auth/crypto';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { readConfig } from '../src/config.js';
import { convertWorkspace } from '../src/collaboration/persistence.js';
import { defaultRealtimeLimits, realtimeProtocol, type RealtimeLimits } from '../src/collaboration/realtime.js';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function message(socket: WebSocket): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off('message', received); reject(Error('Message timeout')); }, 2000);
    function received(data: WebSocket.RawData) { clearTimeout(timer); resolve(JSON.parse(data.toString())); }
    socket.once('message', received);
  });
}
function closed(socket: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Close timeout')), 2500);
    socket.once('close', code => { clearTimeout(timer); resolve(code); });
  });
}
test('authenticated realtime transport and lifecycle', async t => {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database && new URL(database).pathname.endsWith('_test'));
  const pool = createPool(database); await runMigrations(pool);
  const config = readConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: database });
  const users = Array.from({ length: 4 }, () => randomUUID());
  const sessions: { userId: string; sessionId: string; cookie: string }[] = [];
  t.after(async () => {
    try { await pool.query('DELETE FROM "user" WHERE id = ANY($1::uuid[])', [users]); }
    finally { await pool.end(); }
  });
  async function session(userId: string, ttl = 86400) {
    const token = randomUUID(), sessionId = randomUUID();
    await pool.query('INSERT INTO "session" (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, clock_timestamp() + $4 * interval \'1 second\', now())', [sessionId, token, userId, ttl]);
    return { userId, sessionId, cookie: 'codetogether.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, config.secret)) };
  }
  for (const user of users) {
    await pool.query('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [user, 'Realtime test', user + '@example.test']);
    sessions.push(await session(user));
  }
  async function workspace() {
    const row = (await pool.query("INSERT INTO workspaces (owner_id, name, language, code) VALUES ($1, 'Transport fixture', 'python', 'original source') RETURNING id", [users[0]])).rows[0];
    await convertWorkspace(pool, sessions[0], row.id, 1);
    await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')", [row.id, users[1], users[2]]);
    return row.id as string;
  }
  const id = await workspace(), otherId = await workspace();
  async function server(context: TestContext, overrides: Partial<RealtimeLimits> = {}, databasePool = pool) {
    const instance = await createApp({ ...config, realtimeLimits: { ...defaultRealtimeLimits, heartbeatMs: 10000, heartbeatTimeoutMs: 30, helloTimeoutMs: 500, closeGraceMs: 30, ...overrides } }, databasePool, false);
    await instance.app.listen({ host: '127.0.0.1', port: 0 });
    const address = instance.app.server.address(); assert.ok(address && typeof address !== 'string');
    const port = address.port;
    const sockets: WebSocket[] = [];
    context.after(async () => { for (const socket of sockets) socket.terminate(); await instance.app.close(); });
    async function open(account = 0, target = id, options: { origin?: string | null; protocol?: string; cookie?: string; autoPong?: boolean; suffix?: string } = {}) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/workspaces/${target}/realtime${options.suffix ?? ''}`, options.protocol ?? realtimeProtocol, {
        headers: { cookie: options.cookie ?? (account >= 0 ? sessions[account].cookie : ''), ...(options.origin === null ? {} : { origin: options.origin ?? config.origin }) }, autoPong: options.autoPong ?? true,
      });
      sockets.push(ws); ws.on('error', () => {});
      await once(ws, 'open'); return ws;
    }
    async function ready(account = 0, target = id, options: Parameters<typeof open>[2] = {}) {
      const socket = await open(account, target, options); const welcome = message(socket);
      socket.send(JSON.stringify({ type: 'hello', accountId: users[account] }));
      return { socket, welcome: await welcome };
    }
    return { ...instance, open, ready, baseUrl: `ws://127.0.0.1:${port}` };
  }
  await t.test('owner/editor/viewer connections get only their authenticated room descriptor; HTTP access is not an upgrade', async context => {
    const instance = await server(context);
    for (const account of [0, 1, 2]) {
      const { socket, welcome } = await instance.ready(account);
      assert.equal(welcome.workspaceId, id); assert.equal(welcome.userId, users[account]);
      assert.equal(welcome.role, ['owner', 'editor', 'viewer'][account]); assert.equal(welcome.mutations, false);
      const response = message(socket); socket.send('{"type":"ping","nonce":"safe"}'); assert.equal((await response).nonce, 'safe');
    }
    assert.equal((await instance.app.inject({ url: `/api/workspaces/${id}/realtime` })).statusCode, 426);
  });
  await t.test('guests, forged/expired cookies, nonmembers, personal and nonexistent workspaces are rejected', async context => {
    const instance = await server(context);
    await assert.rejects(instance.open(-1), /401/);
    await assert.rejects(instance.open(3), /404/);
    await assert.rejects(instance.open(0, randomUUID()), /404/);
    await assert.rejects(instance.open(0, id, { cookie: 'codetogether.session_token=forged.invalid' }), /401/);
    const expired = await session(users[0], -1);
    await assert.rejects(instance.open(0, id, { cookie: expired.cookie }), /401/);
    const personal = (await pool.query("INSERT INTO workspaces (owner_id, name, language) VALUES ($1, 'Personal', 'java') RETURNING id", [users[0]])).rows[0].id;
    await assert.rejects(instance.open(0, personal), /404/);
    assert.equal(instance.realtime.connectionCount, 0);
  });
  await t.test('missing/foreign/null origins, bad IDs, protocols and query credentials are rejected', async context => {
    const instance = await server(context);
    for (const origin of [null, 'null', 'https://evil.example']) await assert.rejects(instance.open(0, id, { origin }), /403/);
    await assert.rejects(instance.open(0, 'invalid'), /400/);
    await assert.rejects(instance.open(0, id, { protocol: 'wrong-version' }), /400/);
    await assert.rejects(instance.open(0, id, { suffix: '?token=do-not-accept' }), /400/);
    assert.equal(instance.realtime.connectionCount, 0);
  });
  await t.test('eight simultaneous upgrades reserve exactly five seats and release them on close', async context => {
    // Keep pending seats alive while all eight authentication attempts settle.
    const instance = await server(context, { helloTimeoutMs: defaultRealtimeLimits.helloTimeoutMs });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => instance.open()));
    const sockets = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    assert.equal(sockets.length, 5); assert.equal(instance.realtime.connectionCount, 5);
    assert.ok(sockets.every(socket => socket.readyState === WebSocket.OPEN));
    for (const result of results) if (result.status === 'rejected') assert.match(String(result.reason), /409/);
    await Promise.all(sockets.map(async socket => { const done = closed(socket); socket.close(); await done; }));
    await delay(20); assert.equal(instance.realtime.connectionCount, 0); assert.equal(instance.realtime.roomCount, 0);
    await instance.ready(); assert.equal(instance.realtime.connectionCount, 1);
  });
  await t.test('workspace-configured capacity and global capacity reject excess sockets', async context => {
    const instance = await server(context, { maxConnections: 1 });
    await instance.ready(); await assert.rejects(instance.open(0, otherId), /503/);
    const another = await workspace();
    await pool.query('UPDATE workspaces SET participant_connection_limit = 1 WHERE id = $1', [another]);
    const fresh = await server(context); await fresh.ready(0, another); await assert.rejects(fresh.open(1, another), /409/);
  });
  await t.test('account spoofing, cross-room messages, binary and CRDT mutations are rejected without persistence', async context => {
    const instance = await server(context);
    const impostor = await instance.open(); const gone = closed(impostor);
    impostor.send(JSON.stringify({ type: 'hello', accountId: users[1] })); assert.equal(await gone, 1008);
    for (const data of [JSON.stringify({ type: 'update', code: 'must not save' }), JSON.stringify({ type: 'ping', workspaceId: otherId }), Buffer.from([0, 0])]) {
      const { socket } = await instance.ready(); const done = closed(socket); socket.send(data); assert.ok([1008, 1003].includes(await done));
    }
    assert.equal((await pool.query('SELECT code FROM workspaces WHERE id = $1', [id])).rows[0].code, 'original source');
    assert.equal((await pool.query('SELECT committed_seq::text AS seq FROM workspace_documents WHERE workspace_id = $1', [id])).rows[0].seq, '0');
  });
  await t.test('rooms never forward ping or other client data to unrelated connections', async context => {
    const instance = await server(context);
    const first = await instance.ready(), second = await instance.ready(0, otherId);
    let foreignMessages = 0; second.socket.on('message', () => { foreignMessages++; });
    const response = message(first.socket); first.socket.send('{"type":"ping","nonce":"room-one"}'); await response; await delay(30);
    assert.equal(foreignMessages, 0);
  });
  await t.test('malformed/extra-field messages, over-limit frames and missing HELLO close safely', async context => {
    const instance = await server(context, { helloTimeoutMs: 100, maxPayload: 256 });
    for (const raw of ['{bad', '[]', 'null', '{"type":"ping","unknown":true}', 'x'.repeat(300)]) {
      const { socket } = await instance.ready(); const done = closed(socket); socket.send(raw); assert.ok([1008, 1009].includes(await done));
    }
    const missingHello = await instance.open(); assert.equal(await closed(missingHello), 4408);
    assert.equal(instance.realtime.connectionCount, 0);
  });
  await t.test('message rate limiting closes floods and pending-message queues do not grow', async context => {
    const instance = await server(context, { messagesPerSecond: 1 });
    const { socket } = await instance.ready(); const done = closed(socket); socket.send('{"type":"ping"}'); assert.equal(await done, 4429);
    const fresh = await server(context); const opened = await fresh.open(); const closedPending = closed(opened);
    opened.send(JSON.stringify({ type: 'hello', accountId: users[0] })); opened.send('{"type":"ping"}'); assert.equal(await closedPending, 1008);
  });
  await t.test('member removal and role changes affect open sockets after the administration transaction', async context => {
    const target = await workspace(), instance = await server(context);
    const { socket } = await instance.ready(1, target);
    const changed = message(socket);
    assert.equal((await instance.app.inject({ method: 'PATCH', url: `/api/workspaces/${target}/members/${users[1]}`, headers: { cookie: sessions[0].cookie, origin: config.origin }, payload: { role: 'viewer' } })).statusCode, 204);
    assert.deepEqual(await changed, { type: 'role', role: 'viewer' });
    const done = closed(socket);
    assert.equal((await instance.app.inject({ method: 'DELETE', url: `/api/workspaces/${target}/members/${users[1]}`, headers: { cookie: sessions[0].cookie, origin: config.origin } })).statusCode, 204);
    assert.equal(await done, 4403); assert.equal(instance.realtime.connectionCount, 0);
  });
  await t.test('session expiration, server-side revocation and workspace deletion fail subsequent checks', async context => {
    const instance = await server(context);
    const short = await session(users[0], 0.4);
    const { socket } = await instance.ready(0, id, { cookie: short.cookie }); assert.equal(await closed(socket), 4401);
    const revoked = await session(users[0]); const next = await instance.ready(0, id, { cookie: revoked.cookie }); const revokedClose = closed(next.socket);
    await pool.query('DELETE FROM "session" WHERE id = $1', [revoked.sessionId]); await instance.realtime.tick(); assert.equal(await revokedClose, 4401);
    const target = await workspace(), opened = await instance.ready(0, target), deleted = closed(opened.socket);
    await pool.query('DELETE FROM workspaces WHERE id = $1', [target]); await instance.realtime.tick(); assert.equal(await deleted, 4403);
  });
  await t.test('logout closes every socket bound to that session without changing another session', async context => {
    const instance = await server(context); const logged = await session(users[0]);
    const one = await instance.ready(0, id, { cookie: logged.cookie }), two = await instance.ready(0, otherId, { cookie: logged.cookie });
    const remaining = await instance.ready(0, id), first = closed(one.socket), second = closed(two.socket);
    assert.equal((await instance.app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { cookie: logged.cookie, origin: config.origin }, payload: {} })).statusCode, 200);
    assert.equal(await first, 4401); assert.equal(await second, 4401); assert.equal(remaining.socket.readyState, WebSocket.OPEN);
  });
  await t.test('heartbeat requires matching pong, detects dead peers and preserves healthy peers', async context => {
    const instance = await server(context);
    const healthy = await instance.ready(), dead = await instance.ready(1, id, { autoPong: false });
    const done = closed(dead.socket); await instance.realtime.tick(); dead.socket.pong('wrong-challenge'); await delay(70); await instance.realtime.tick();
    assert.equal(await done, 4408); assert.equal(healthy.socket.readyState, WebSocket.OPEN);
  });
  await t.test('periodic revalidation catches external membership changes without client traffic', async context => {
    const target = await workspace(); const instance = await server(context, { heartbeatMs: 30, heartbeatTimeoutMs: 150, messagesPerSecond: 1000 });
    const opened = await instance.ready(2, target), done = closed(opened.socket);
    await pool.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [target, users[2]]);
    assert.equal(await done, 4403);
  });
  await t.test('graceful shutdown releases registry rooms and closes active transports', async context => {
    const instance = await server(context); const opened = await instance.ready(); const done = closed(opened.socket);
    await instance.app.close(); assert.equal(await done, 1001); assert.equal(instance.realtime.connectionCount, 0); assert.equal(instance.realtime.roomCount, 0);
  });
  await t.test('slow-consumer backpressure closes only the affected connection', async context => {
    const instance = await server(context);
    const first = await instance.ready();
    const serverSocket = [...instance.app.websocketServer.clients][0];
    Object.defineProperty(serverSocket, 'bufferedAmount', { configurable: true, get: () => 1000000 });
    const done = closed(first.socket); first.socket.send('{"type":"ping"}'); assert.equal(await done, 4408);
    delete (serverSocket as unknown as { bufferedAmount?: number }).bufferedAmount;
    const healthy = await instance.ready(); assert.equal(healthy.socket.readyState, WebSocket.OPEN);
  });
  await t.test('database outages reject admissions and fail closed for active connections', async context => {
    let down = false;
    const failing = new Proxy(pool, { get(target, prop) {
      if (prop === 'query' || prop === 'connect') return (...args: unknown[]) => {
        if (down) return Promise.reject(Error('private database failure'));
        return (Reflect.get(target, prop) as Function).apply(target, args);
      };
      const value = Reflect.get(target, prop); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const instance = await server(context, {}, failing), opened = await instance.ready(), done = closed(opened.socket);
    down = true; await instance.realtime.tick(); assert.equal(await done, 1013);
    await assert.rejects(instance.open(), /503/);
    const failureBody = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(`${instance.baseUrl}/api/workspaces/${id}/realtime`, realtimeProtocol, { headers: { cookie: sessions[0].cookie, origin: config.origin } });
      socket.on('error', () => {});
      socket.once('unexpected-response', (_request, response) => {
        let body = ''; response.on('data', chunk => { body += chunk.toString(); });
        response.once('end', () => { socket.terminate(); resolve(body); });
        response.once('error', reject);
      });
    });
    assert.ok(!failureBody.includes('private database failure')); assert.ok(!failureBody.includes(config.secret));
    assert.equal(JSON.parse(failureBody).code, 'SERVICE_UNAVAILABLE');
    down = false; await instance.ready();
  });
  await t.test('capacity reductions close excess sockets and leave no over-limit admitted room', async context => {
    const target = await workspace(), instance = await server(context);
    const sockets = await Promise.all([0, 1, 2].map(account => instance.ready(account, target)));
    // Concurrent upgrades need not reserve seats in request-array order.
    const removed = Promise.race(sockets.map(({ socket }) => closed(socket)));
    await pool.query('UPDATE workspaces SET participant_connection_limit = 2 WHERE id = $1', [target]);
    await instance.realtime.revalidateWorkspace(target); assert.equal(await removed, 4409);
    await delay(20); assert.equal(instance.realtime.connectionCount, 2);
    assert.equal(sockets.filter(({ socket }) => socket.readyState === WebSocket.CLOSED).length, 1);
    assert.equal(sockets.filter(({ socket }) => socket.readyState === WebSocket.OPEN).length, 2);
    await assert.rejects(instance.open(0, target), /409/);
  });
  await t.test('upgrade attempts are rate-limited before unbounded session checks', async context => {
    const instance = await server(context);
    for (let attempt = 0; attempt < 30; attempt++) await assert.rejects(instance.open(-1), /401/);
    await assert.rejects(instance.open(-1), /429/);
    assert.equal(instance.realtime.connectionCount, 0);
  });
});
