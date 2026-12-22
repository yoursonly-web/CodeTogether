import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { writeSyncStep1, readSyncMessage } from 'y-protocols/sync';
import { makeSignature } from 'better-auth/crypto';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { readConfig } from '../src/config.js';
import { convertWorkspace, readCollaborativeDocument } from '../src/collaboration/persistence.js';
import { defaultRealtimeLimits, type RealtimeLimits } from '../src/collaboration/realtime.js';
import { documentProtocol, snapshotPacket, updatePacket, type WorkspaceSyncQueue } from '../src/collaboration/sync-protocol.js';

type Control = Record<string, any>;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) { assert.ok(Date.now() < deadline, 'Condition timeout'); await delay(5); }
}
class Client {
  readonly doc = new Y.Doc({ gc: false });
  readonly controls: Control[] = [];
  readonly frameSizes: number[] = [];
  private events = new EventEmitter();
  private receiving?: { header: Control; parts: Buffer[]; received: number };
  closeCode?: number;
  epoch = '';
  constructor(readonly socket: WebSocket) {
    this.doc.getText('code'); this.doc.getText('stdin');
    socket.on('error', () => {});
    socket.on('close', code => { this.closeCode = code; this.events.emit('notice'); });
    socket.on('message', (raw, binary) => {
      if (!binary) {
        const value = JSON.parse(raw.toString()) as Control;
        if (value.type === 'welcome') this.epoch = value.epoch;
        if (value.type === 'document') {
          assert.equal(this.receiving, undefined, 'Document streams must not interleave');
          this.receiving = { header: value, parts: [], received: 0 };
        } else { this.controls.push(value); this.events.emit('notice'); }
      } else {
        const part = Buffer.from(raw as Buffer), receiving = this.receiving; assert.ok(receiving);
        this.frameSizes.push(part.length); receiving.parts.push(part); receiving.received += part.length;
        assert.ok(receiving.received <= receiving.header.bytes);
        if (receiving.received === receiving.header.bytes) {
          const decoder = decoding.createDecoder(Buffer.concat(receiving.parts));
          readSyncMessage(decoder, encoding.createEncoder(), this.doc, 'server'); assert.equal(decoding.hasContent(decoder), false);
          this.controls.push(receiving.header); this.receiving = undefined; this.events.emit('notice');
        }
      }
    });
  }
  get code() { return this.doc.getText('code').toString(); }
  next(predicate: (value: Control) => boolean): Promise<Control> {
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.events.off('notice', check); };
      const check = () => {
        const index = this.controls.findIndex(predicate);
        if (index >= 0) { const [value] = this.controls.splice(index, 1); cleanup(); resolve(value); }
        else if (this.closeCode !== undefined) { cleanup(); reject(Error('Client closed ' + this.closeCode)); }
      };
      const timer = setTimeout(() => { cleanup(); reject(Error('Control timeout')); }, 8000);
      this.events.on('notice', check); check();
    });
  }
  async command(input: object | Uint8Array) {
    const idle = this.next(value => value.type === 'idle');
    this.socket.send(input instanceof Uint8Array ? input : JSON.stringify(input));
    return idle;
  }
  async packet(data: Uint8Array, epoch = this.epoch, requestId = randomUUID()) {
    await this.command({ type: 'sync', requestId, epoch, bytes: data.length });
    const early = this.controls.findIndex(value => value.type === 'reject');
    if (early >= 0) return this.controls.splice(early, 1)[0];
    for (let offset = 0; offset < data.length; offset += 4096) {
      await this.command(data.subarray(offset, offset + 4096));
      const rejected = this.controls.findIndex(value => value.type === 'reject');
      if (rejected >= 0) return this.controls.splice(rejected, 1)[0];
    }
    return this.next(value => value.requestId === requestId && (value.type === 'ack' || (value.type === 'document' && value.kind === 'diff')));
  }
  edit(code: string, input?: string) {
    const vector = Y.encodeStateVector(this.doc);
    this.doc.getText('code').insert(0, code);
    if (input) this.doc.getText('stdin').insert(0, input);
    return Y.encodeStateAsUpdate(this.doc, vector);
  }
}
interface Fault { target: string; mode: 'writer' | 'before' | 'after' | 'pause' | 'publish-pause' | 'fragment-pause'; reached?: () => void; gate?: Promise<void> }

test('durable authenticated Yjs WebSocket synchronization', async t => {
  const database = process.env.TEST_DATABASE_URL; assert.ok(database && new URL(database).pathname.endsWith('_test'));
  const pool = createPool(database); await runMigrations(pool);
  const config = readConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: database });
  const users = Array.from({ length: 4 }, () => randomUUID());
  const sessions = users.map(userId => ({ userId, sessionId: randomUUID(), cookie: '' }));
  for (const session of sessions) {
    await pool.query('INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)', [session.userId, 'Sync test', session.userId + '@example.test']);
    const token = randomUUID();
    await pool.query('INSERT INTO "session" (id,token,"userId","expiresAt","updatedAt") VALUES ($1,$2,$3,now()+interval \'1 day\',now())', [session.sessionId, token, session.userId]);
    session.cookie = 'codetogether.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, config.secret));
  }
  t.after(async () => { try { await pool.query('DELETE FROM "user" WHERE id = ANY($1::uuid[])', [users]); } finally { await pool.end(); } });
  async function workspace(code = 'base', stdin = 'input') {
    const id = (await pool.query("INSERT INTO workspaces (owner_id,name,language,code,stdin) VALUES ($1,'Sync fixture','python',$2,$3) RETURNING id", [users[0], code, stdin])).rows[0].id as string;
    await convertWorkspace(pool, sessions[0], id, 1);
    await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES ($1,$2,'editor'),($1,$3,'viewer')", [id,users[1],users[2]]);
    return id;
  }
  let fault: Fault | undefined;
  const faultPool = new Proxy(pool, { get(target, key) {
    if (key === 'connect') return async () => {
      const client = await target.connect(); let writing = false, workspaceId: unknown;
      return new Proxy(client, { get(inner, prop) {
        if (prop === 'query') return async (sql: string, values?: unknown[]) => {
          const writer = typeof sql === 'string' && sql.startsWith('SELECT persist_workspace_document');
          if (sql === 'SELECT id FROM workspaces WHERE id = $1 FOR UPDATE') workspaceId = values?.[0];
          if (writer && values?.[0] === fault?.target) {
            writing = true;
            if (fault?.mode === 'writer') throw Error('Private injected writer failure');
          }
          const current = sql === 'COMMIT' && (writing || (fault?.mode === 'fragment-pause' && workspaceId === fault.target)) ? fault : undefined;
          if (current?.mode === 'pause') { current.reached!(); await current.gate; }
          if (current?.mode === 'before') throw Error('Private injected COMMIT failure');
          const result = await inner.query(sql, values);
          if (current?.mode === 'publish-pause') { current.reached!(); await current.gate; }
          if (current?.mode === 'fragment-pause') { current.reached!(); await current.gate; }
          if (current?.mode === 'after') throw Error('Private lost COMMIT response');
          return result;
        };
        const value = Reflect.get(inner, prop); return typeof value === 'function' ? value.bind(inner) : value;
      } });
    };
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } }) as Pool;
  async function server(context: TestContext, backing = faultPool, overrides: Partial<RealtimeLimits> = {}) {
    const instance = await createApp({ ...config, realtimeLimits: { ...defaultRealtimeLimits, messagesPerSecond: 1000, heartbeatMs: 10000, heartbeatTimeoutMs: 20000, closeGraceMs: 30, ...overrides } }, backing, false);
    await instance.app.listen({ host: '127.0.0.1', port: 0 });
    const address = instance.app.server.address(); assert.ok(address && typeof address !== 'string'); const port = address.port;
    const clients: Client[] = [];
    context.after(async () => { fault = undefined; for (const client of clients) { client.socket.terminate(); client.doc.destroy(); } await instance.app.close(); });
    async function connect(id: string, account = 0, cookie = sessions[account].cookie) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/workspaces/${id}/realtime`, documentProtocol, { headers: { cookie, origin: config.origin } });
      const client = new Client(socket); clients.push(client); await once(socket, 'open');
      await client.command({ type: 'hello', accountId: users[account] });
      return client;
    }
    return { ...instance, connect };
  }
  const snapshot = (id: string) => readCollaborativeDocument(pool, sessions[0], id);

  await t.test('initial owner/editor/viewer snapshots preserve code/stdin and respect frame limits', async context => {
    const id = await workspace('x'.repeat(20000), 'y'.repeat(10000)), instance = await server(context);
    const clients = await Promise.all([0,1,2].map(account => instance.connect(id, account)));
    for (const client of clients) {
      assert.equal(client.code, 'x'.repeat(20000)); assert.equal(client.doc.getText('stdin').toString(), 'y'.repeat(10000));
      assert.ok(client.frameSizes.length > 1); assert.ok(client.frameSizes.every(size => size <= 4096));
      const welcome = await client.next(value => value.type === 'welcome'); assert.equal(welcome.mutations, client !== clients[2]);
    }
    await assert.rejects(instance.connect(id, 3), /404/);
  });
  await t.test('simultaneous authenticated owner/editor edits converge on every participant and PostgreSQL', async context => {
    const id = await workspace(), instance = await server(context);
    const [owner, editor, viewer] = await Promise.all([0,1,2].map(account => instance.connect(id, account)));
    const one = owner.edit('A', 'one'), two = editor.edit('B', 'two');
    const acks = await Promise.all([owner.packet(updatePacket(one)), editor.packet(updatePacket(two))]);
    assert.ok(acks.every(ack => ack.type === 'ack')); assert.notEqual(acks[0].sequence, acks[1].sequence);
    await until(() => owner.code === editor.code && editor.code === viewer.code);
    const saved = await snapshot(id); assert.equal(saved.code, owner.code); assert.equal(saved.stdin, viewer.doc.getText('stdin').toString());
    assert.equal(saved.sequence, '2'); assert.ok(saved.code.includes('A') && saved.code.includes('B'));
  });
  await t.test('duplicate proposals and delete-only changes are idempotent in content and durably sequenced', async context => {
    const id = await workspace(), instance = await server(context), client = await instance.connect(id);
    const update = client.edit('duplicate'), request = randomUUID();
    const first = await client.packet(updatePacket(update), client.epoch, request);
    const second = await client.packet(updatePacket(update), client.epoch, request);
    assert.equal(first.updateHash, createHash('sha256').update(update).digest('hex')); assert.equal(second.updateHash, first.updateHash);
    assert.notEqual(second.sequence, first.sequence); assert.equal((await snapshot(id)).code, 'duplicatebase');
    const vector = Y.encodeStateVector(client.doc); client.doc.getText('code').delete(0, client.code.length);
    assert.equal((await client.packet(updatePacket(Y.encodeStateAsUpdate(client.doc, vector)))).type, 'ack'); assert.equal((await snapshot(id)).code, '');
  });
  await t.test('fragmented Unicode code/stdin updates reconstruct exactly and remain within frame limits', async context => {
    const id = await workspace(), instance = await server(context), owner = await instance.connect(id), viewer = await instance.connect(id, 2);
    const code = '\u{1F642}'.repeat(10000), input = 's'.repeat(5000);
    const ack = await owner.packet(updatePacket(owner.edit(code, input)));
    assert.equal(ack.type, 'ack'); await until(() => viewer.code === code + 'base');
    const saved = await snapshot(id); assert.equal(saved.code, code + 'base'); assert.equal(saved.stdin, input + 'input');
    assert.ok(viewer.frameSizes.every(size => size <= 4096)); assert.equal(instance.realtime.documents.bufferedBytes, 0);
  });
  await t.test('causally incomplete out-of-order updates request resync without contaminating authoritative state', async context => {
    const id = await workspace(), instance = await server(context), client = await instance.connect(id), before = await snapshot(id);
    const local = new Y.Doc({ gc: false }); Y.applyUpdate(local, before.state);
    let vector = Y.encodeStateVector(local); local.getText('code').insert(0, 'first'); const first = Y.encodeStateAsUpdate(local, vector);
    vector = Y.encodeStateVector(local); local.getText('code').insert(0, 'second'); const second = Y.encodeStateAsUpdate(local, vector);
    const rejected = await client.packet(updatePacket(second)); assert.equal(rejected.code, 'RESYNC_REQUIRED');
    assert.deepEqual(await snapshot(id), before);
    await client.packet(updatePacket(first)); await client.packet(updatePacket(second)); assert.equal((await snapshot(id)).code, local.getText('code').toString());
    local.destroy();
  });
  await t.test('state-vector sync is read-only and both update and sync-step-2 mutations reject viewers', async context => {
    const id = await workspace(), instance = await server(context), viewer = await instance.connect(id, 2), before = await snapshot(id);
    const step1 = encoding.createEncoder(); writeSyncStep1(step1, viewer.doc);
    assert.equal((await viewer.packet(encoding.toUint8Array(step1))).kind, 'diff');
    const update = viewer.edit('unauthorized');
    for (const data of [updatePacket(update), snapshotPacket(Y.encodeStateAsUpdate(viewer.doc))]) assert.equal((await viewer.packet(data)).code, 'READ_ONLY');
    assert.deepEqual(await snapshot(id), before);
  });
  await t.test('workspace broadcasts never reach unrelated rooms and room override fields are rejected', async context => {
    const a = await workspace(), b = await workspace('other'), instance = await server(context), first = await instance.connect(a), other = await instance.connect(b);
    const ack = await first.packet(updatePacket(first.edit('only-a'))); assert.equal(ack.type, 'ack'); assert.equal(other.code, 'other');
    await first.command({ type: 'sync', requestId: randomUUID(), epoch: first.epoch, bytes: 4, workspaceId: b });
    assert.equal((await first.next(value => value.type === 'reject')).code, 'INVALID_SYNC_REQUEST');
    assert.equal((await snapshot(b)).sequence, '0');
  });
  await t.test('queued writes revalidate role and removal before authoritative mutation', async context => {
    for (const remove of [false, true]) {
      const id = await workspace(), instance = await server(context), editor = await instance.connect(id, 1), before = await snapshot(id);
      const queue = (instance.realtime.documents as unknown as { queue: WorkspaceSyncQueue }).queue;
      let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
      const blocked = queue.run(id, () => gate);
      const pending = editor.packet(updatePacket(editor.edit('must not persist'))).then(value => ({ value }), error => ({ error }));
      try {
        await until(() => instance.realtime.documents.pendingOperations === 2);
        if (remove) await pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [id,users[1]]);
        else await pool.query("UPDATE workspace_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2", [id,users[1]]);
      } finally { release(); }
      await blocked; const result = await pending;
      if (remove) { assert.ok('error' in result); assert.equal(editor.closeCode, 4403); }
      else { assert.ok('value' in result); assert.equal(result.value.code, 'READ_ONLY'); }
      assert.deepEqual(await snapshot(id), before);
    }
  });
  await t.test('malformed, structurally invalid, oversized and wrong-epoch proposals leave persisted state unchanged', async context => {
    const id = await workspace(), instance = await server(context), client = await instance.connect(id), before = await snapshot(id);
    const badRoot = new Y.Doc(); badRoot.getMap('code').set('secret', 'invalid');
    const big = new Y.Doc(); big.getText('code').insert(0, 'x'.repeat(65537));
    for (const data of [new Uint8Array([255,255]), updatePacket(new Uint8Array([255])), updatePacket(Y.encodeStateAsUpdate(badRoot)), updatePacket(Y.encodeStateAsUpdate(big))]) {
      assert.equal((await client.packet(data)).type, 'reject'); assert.deepEqual(await snapshot(id), before);
    }
    assert.equal((await client.packet(updatePacket(new Uint8Array([0,0])), randomUUID())).code, 'EPOCH_CONFLICT');
    await client.command({ type: 'sync', requestId: randomUUID(), epoch: client.epoch, bytes: 524305 });
    assert.equal((await client.next(value => value.type === 'reject')).code, 'INVALID_SYNC_REQUEST');
    await client.command({ type: 'sync', requestId: randomUUID(), epoch: client.epoch, bytes: 2 });
    await client.command(new Uint8Array(3)); assert.equal((await client.next(value => value.type === 'reject')).code, 'INVALID_FRAGMENT');
    assert.equal(instance.realtime.documents.bufferedBytes, 0); assert.deepEqual(await snapshot(id), before); badRoot.destroy(); big.destroy();
  });
  await t.test('partial uploads release memory on disconnect and oversized WebSocket frames close safely', async context => {
    const id = await workspace(), instance = await server(context), client = await instance.connect(id), before = await snapshot(id);
    await client.command({ type: 'sync', requestId: randomUUID(), epoch: client.epoch, bytes: 10000 });
    await client.command(new Uint8Array(20)); assert.equal(instance.realtime.documents.bufferedBytes, 10000);
    client.socket.terminate(); await until(() => instance.realtime.documents.bufferedBytes === 0);
    const huge = await instance.connect(id); huge.socket.send(new Uint8Array(4097)); await until(() => huge.closeCode !== undefined);
    assert.equal(huge.closeCode, 1009); assert.deepEqual(await snapshot(id), before);
  });
  await t.test('acknowledgements and broadcasts are withheld until successful PostgreSQL COMMIT', async context => {
    const id = await workspace(), instance = await server(context), sender = await instance.connect(id), viewer = await instance.connect(id, 2);
    let reached!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    fault = { target: id, mode: 'pause', reached, gate };
    const pending = sender.packet(updatePacket(sender.edit('durable')));
    try {
      await paused; assert.equal(sender.controls.filter(value => value.type === 'ack').length, 0);
      assert.equal(viewer.code, 'base'); assert.equal((await pool.query('SELECT committed_seq::text AS seq FROM workspace_documents WHERE workspace_id=$1',[id])).rows[0].seq, '0');
    } finally { fault = undefined; release(); }
    const ack = await pending; assert.equal(ack.type, 'ack'); await until(() => viewer.code === 'durablebase'); assert.equal((await snapshot(id)).sequence, ack.sequence);
  });
  await t.test('disconnect during fragment authorization releases its memory reservation exactly once', async context => {
    const id = await workspace(), instance = await server(context), client = await instance.connect(id), before = await snapshot(id);
    const data = updatePacket(new Uint8Array([0,0]));
    await client.command({ type: 'sync', requestId: randomUUID(), epoch: client.epoch, bytes: data.length });
    let reached!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    fault = { target: id, mode: 'fragment-pause', reached, gate };
    const sending = client.command(data).catch(error => error);
    try { await paused; client.socket.terminate(); await until(() => instance.realtime.documents.bufferedBytes === 0); }
    finally { fault = undefined; release(); }
    await sending; await until(() => instance.realtime.documents.pendingOperations === 0);
    assert.equal(instance.realtime.documents.bufferedBytes, 0); assert.deepEqual(await snapshot(id), before);
  });
  await t.test('writer/COMMIT failures never broadcast or acknowledge rolled-back proposals', async context => {
    for (const mode of ['writer', 'before'] as const) {
      const id = await workspace(), instance = await server(context), sender = await instance.connect(id), viewer = await instance.connect(id, 2), before = await snapshot(id);
      fault = { target: id, mode };
      await assert.rejects(sender.packet(updatePacket(sender.edit('rollback'))), /Client closed 1013/); fault = undefined;
      assert.equal(sender.controls.some(value => value.type === 'ack'), false); assert.equal(viewer.code, 'base');
      assert.deepEqual(await snapshot(id), before);
    }
  });
  await t.test('active member removal after COMMIT but before publication prevents outbound content', async context => {
    const id = await workspace(), instance = await server(context), sender = await instance.connect(id), viewer = await instance.connect(id, 2);
    let reached!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    fault = { target: id, mode: 'publish-pause', reached, gate };
    const pending = sender.packet(updatePacket(sender.edit('authorized')));
    try {
      await paused;
      const response = await instance.app.inject({ method: 'DELETE', url: `/api/workspaces/${id}/members/${users[2]}`,
        headers: { cookie: sessions[0].cookie, origin: config.origin } });
      assert.equal(response.statusCode, 204); await until(() => viewer.closeCode === 4403);
    } finally { fault = undefined; release(); }
    assert.equal((await pending).type, 'ack'); assert.equal(viewer.code, 'base');
    assert.equal(viewer.controls.some(value => value.type === 'document' && value.kind === 'update'), false);
    assert.equal((await snapshot(id)).code, 'authorizedbase');
  });
  await t.test('lost COMMIT response gives no false acknowledgement and reconnect reconstructs committed state', async context => {
    const id = await workspace(), instance = await server(context), sender = await instance.connect(id), viewer = await instance.connect(id, 2);
    fault = { target: id, mode: 'after' };
    await assert.rejects(sender.packet(updatePacket(sender.edit('committed'))), /Client closed 1013/); fault = undefined;
    assert.equal(sender.controls.some(value => value.type === 'ack' || (value.type === 'reject')), false); assert.equal(viewer.code, 'base');
    const reconnected = await instance.connect(id); assert.equal(reconnected.code, 'committedbase'); assert.equal((await snapshot(id)).sequence, '1');
  });
  await t.test('a session revoked after document COMMIT cannot receive the committed broadcast', async context => {
    const id = await workspace(), instance = await server(context), sender = await instance.connect(id);
    const token = randomUUID(), sessionId = randomUUID();
    await pool.query('INSERT INTO "session" (id,token,"userId","expiresAt","updatedAt") VALUES ($1,$2,$3,now()+interval \'1 day\',now())', [sessionId,token,users[2]]);
    const cookie = 'codetogether.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, config.secret));
    const viewer = await instance.connect(id, 2, cookie);
    let reached!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    fault = { target: id, mode: 'publish-pause', reached, gate };
    const pending = sender.packet(updatePacket(sender.edit('committed')));
    try { await paused; await pool.query('DELETE FROM "session" WHERE id=$1', [sessionId]); }
    finally { fault = undefined; release(); }
    assert.equal((await pending).type, 'ack'); await until(() => viewer.closeCode === 4401); assert.equal(viewer.code, 'base');
  });
  await t.test('server restart reconstructs acknowledged CRDT state with a new registry and database pool', async context => {
    const id = await workspace(), instance = await server(context), sender = await instance.connect(id);
    const ack = await sender.packet(updatePacket(sender.edit('restart', 'stdin'))); await instance.app.close();
    const freshPool = createPool(database!); const fresh = await server(context, freshPool); context.after(async () => { await freshPool.end(); });
    const recovered = await fresh.connect(id, 2); assert.equal(recovered.code, 'restartbase'); assert.equal(recovered.doc.getText('stdin').toString(), 'stdininput');
    assert.equal((await recovered.next(value => value.type === 'welcome')).sequence, ack.sequence);
  });
  await t.test('room churn cannot exceed the configured global synchronization-lane limit', async context => {
    const old = await workspace(), next = await workspace(), instance = await server(context, faultPool, { maxRooms: 1 });
    const previous = await instance.connect(old);
    const queue = (instance.realtime.documents as unknown as { queue: WorkspaceSyncQueue }).queue;
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const pending = queue.run(old, () => gate);
    try {
      previous.socket.terminate(); await until(() => instance.realtime.roomCount === 0);
      await assert.rejects(instance.connect(next), /Client closed 1013/);
      assert.equal(instance.realtime.documents.queuedRooms, 1);
    } finally { release(); }
    await pending; const admitted = await instance.connect(next); assert.equal(admitted.code, 'base');
  });
});
