import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { authorizeBrowserWorkspace, CollaborationProvider } from '../apps/web/src/collaboration/provider.ts';
import { hashUpdate, packet, readPacket, PROTOCOL } from '../apps/web/src/collaboration/protocol.ts';
import { base64, recoveryKey } from '../apps/web/src/collaboration/recovery.ts';
import { editText } from './collaboration-helpers.mts';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) { const end = Date.now() + 5000; while (!predicate()) { assert.ok(Date.now() < end, 'Condition timeout'); await delay(2); } }
const memory = () => { const values = new Map(); return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }; };
function fixture(t, options = {}) {
  const accountId = randomUUID(), workspaceId = randomUUID(), epoch = randomUUID(), storage = options.storage ?? memory();
  const doc = new Y.Doc({ gc: false }); doc.getText('code').insert(0, 'base'); doc.getText('stdin').insert(0, 'input');
  const sockets = [], frames = []; let holdAck = false, holdIdle = false, reject = false, sequence = 0;
  const held = [];
  class Socket {
    readyState = 0; bufferedAmount = 0; binaryType = ''; receiving;
    onopen; onmessage; onerror; onclose;
    constructor() { sockets.push(this); setTimeout(() => { if (this.readyState === 3) return; this.readyState = 1; this.onopen?.({}); }, 0); }
    control(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
    document(kind, update, requestId = randomUUID()) {
      const data = packet(update); this.control({ type: 'document', kind, epoch, sequence: String(sequence), bytes: data.length, requestId });
      for (let offset = 0; offset < data.length; offset += 17) this.onmessage?.({ data: data.slice(offset, offset + 17).buffer });
    }
    send(data) {
      frames.push(data);
      if (typeof data === 'string') {
        const command = JSON.parse(data);
        if (command.type === 'hello') {
          this.control({ type: 'welcome', protocol: PROTOCOL, userId: accountId, workspaceId, epoch, sequence: '0', role: options.role ?? 'owner', mutations: options.role !== 'viewer', ...(options.limits ? { limits: options.limits } : {}) });
          this.document('snapshot', Y.encodeStateAsUpdate(doc));
        } else if (command.type === 'sync') { this.receiving = { ...command, parts: [], offset: 0 }; this.control({ type: 'continue', requestId: command.requestId, offset: 0 }); }
        else assert.equal(command.type, 'ping');
      } else {
        const current = this.receiving; assert.ok(current); current.parts.push(data); current.offset += data.length;
        if (current.offset < current.bytes) this.control({ type: 'continue', requestId: current.requestId, offset: current.offset });
        else {
          this.receiving = undefined;
          const bytes = new Uint8Array(current.bytes); let offset = 0; for (const part of current.parts) { bytes.set(part, offset); offset += part.length; }
          const update = readPacket(bytes);
          if (reject) this.control({ type: 'reject', requestId: current.requestId, code: 'INVALID_DOCUMENT' });
          else {
            Y.applyUpdate(doc, update); sequence++; this.document('update', update, current.requestId);
            void hashUpdate(update).then(updateHash => {
              const send = () => { if (this.readyState === 1) { this.control({ type: 'ack', requestId: current.requestId, epoch, sequence: String(sequence), updateHash }); if (!holdIdle) this.control({ type: 'idle' }); } };
              if (holdAck) held.push(send); else send();
            });
            return;
          }
        }
      }
      if (!holdIdle) this.control({ type: 'idle' });
    }
    close() { this.readyState = 3; }
    drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  }
  const provider = new CollaborationProvider({ accountId, workspaceId, storage, paceMs: 2, retryMs: 5, timeoutMs: 500,
    authorize: async () => ({ userId: accountId, expiresAt: Date.now() + (options.ttl ?? 10000) }), connect: () => new Socket(), ...options.provider });
  t.after(() => { provider.destroy(); doc.destroy(); }); provider.start();
  return { provider, doc, storage, sockets, frames, accountId, workspaceId, epoch, held,
    holdAck: value => { holdAck = value; }, holdIdle: value => { holdIdle = value; }, reject: value => { reject = value; } };
}

test('fragmented initial snapshot, incremental source and stdin edits, durable save', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit);
  assert.equal(f.provider.code.toString(), 'base'); assert.equal(f.provider.stdin.toString(), 'input');
  f.provider.doc.transact(() => { f.provider.code.insert(0, '😀'); f.provider.stdin.insert(0, 'shared '); }, f.provider.localOrigin);
  await until(() => f.provider.state.status === 'saved');
  assert.equal(f.doc.getText('code').toString(), '😀base'); assert.equal(f.doc.getText('stdin').toString(), 'shared input');
  assert.equal(f.storage.values.size, 0);
});
test('earlier ACK cannot clean later edits; forged hash/epoch/request acknowledgements do not clear pending', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); f.holdAck(true);
  f.provider.doc.transact(() => f.provider.code.insert(0, 'a'), f.provider.localOrigin);
  await until(() => f.held.length === 1);
  f.provider.doc.transact(() => f.provider.code.insert(0, 'b'), f.provider.localOrigin);
  assert.equal(f.provider.state.pending, 2);
  const requestId = JSON.parse(f.frames.find(frame => typeof frame === 'string' && JSON.parse(frame).type === 'sync')).requestId;
  for (const ack of [{ requestId: randomUUID(), epoch: f.epoch, updateHash: '0'.repeat(64) },
    { requestId, epoch: randomUUID(), updateHash: '0'.repeat(64) }, { requestId, epoch: f.epoch, updateHash: '0'.repeat(64) }]) f.sockets[0].control({ type: 'ack', sequence: '1', ...ack });
  assert.equal(f.provider.state.pending, 2); f.held.shift()(); assert.equal(f.provider.state.pending, 1);
  f.holdAck(false); await until(() => f.provider.state.status === 'saved'); assert.equal(f.doc.getText('code').toString(), 'babase');
});
test('ACK without IDLE never sends the next command or marks synchronized', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); f.holdAck(true);
  f.provider.doc.transact(() => f.provider.code.insert(0, 'a'), f.provider.localOrigin); await until(() => f.held.length);
  f.provider.doc.transact(() => f.provider.code.insert(0, 'b'), f.provider.localOrigin);
  f.holdIdle(true); const count = f.frames.length; f.held.shift()(); await delay(30);
  assert.equal(f.frames.length, count); assert.equal(f.provider.state.pending, 1); f.holdIdle(false); f.holdAck(false); f.sockets[0].control({ type: 'idle' });
  await until(() => f.provider.state.status === 'saved');
});
test('viewer never sends update or step-2, even if a local model mutates', async t => {
  const f = fixture(t, { role: 'viewer' }); await until(() => f.provider.state.status === 'read-only'); assert.equal(f.provider.state.canEdit, false);
  f.provider.code.insert(0, 'forbidden'); await delay(25);
  assert.equal(f.provider.state.status, 'rejected'); assert.equal(f.frames.length, 1); assert.equal(f.doc.getText('code').toString(), 'base');
});
test('local undo/redo preserves a remote edit and shared input history', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit);
  editText(f.provider.stdin, 'local input', f.provider.localOrigin); await until(() => f.provider.state.status === 'saved');
  const remote = new Y.Doc({ gc: false }); t.after(() => remote.destroy()); Y.applyUpdate(remote, Y.encodeStateAsUpdate(f.doc));
  const vector = Y.encodeStateVector(remote); remote.getText('stdin').insert(0, 'remote '); const update = Y.encodeStateAsUpdate(remote, vector);
  Y.applyUpdate(f.doc, update); f.sockets[0].document('update', update);
  f.provider.undo(); await until(() => f.provider.state.status === 'saved'); assert.equal(f.provider.stdin.toString(), 'remote input');
  f.provider.redo(); await until(() => f.provider.state.status === 'saved'); assert.equal(f.provider.stdin.toString(), 'remote local input');
});
test('lost ACK reconnect replays pending updates idempotently before marking saved', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); f.holdAck(true);
  editText(f.provider.code, 'after reconnect', f.provider.localOrigin); await until(() => f.held.length);
  f.sockets[0].drop(); assert.equal(f.provider.state.pending, 1); f.holdAck(false);
  await until(() => f.sockets.length === 2 && f.provider.state.status === 'saved');
  assert.equal(f.provider.code.toString(), 'after reconnect'); assert.equal(f.doc.getText('code').toString(), 'after reconnect');
});
test('rejected updates remain in account-scoped recovery and never mutate server state', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); f.reject(true);
  editText(f.provider.code, 'rejected', f.provider.localOrigin); await until(() => f.provider.state.status === 'rejected');
  assert.equal(f.doc.getText('code').toString(), 'base'); assert.match(f.provider.recoveryDownload(), /rejected/);
  assert.ok(f.storage.getItem(recoveryKey(f.accountId, f.workspaceId))); assert.equal(f.provider.state.canEdit, false);
});
test('oversized local source and malformed server packets stop uploads with recovery', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); f.provider.code.insert(0, 'x'.repeat(65537));
  assert.equal(f.provider.state.status, 'rejected'); assert.equal(f.frames.length, 1); assert.match(f.provider.recoveryDownload(), /xxxx/);
  const g = fixture(t); await until(() => g.provider.state.canEdit); g.sockets[0].control({ type: 'document', epoch: g.epoch, kind: 'update', bytes: 99999999, sequence: '1', requestId: randomUUID() });
  assert.equal(g.provider.state.status, 'rejected');
});
test('role downgrade, revocation and session expiry disable writes', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); f.sockets[0].control({ type: 'role', role: 'viewer' });
  assert.equal(f.provider.state.canEdit, false); assert.equal(f.provider.state.status, 'read-only'); f.sockets[0].drop(4403); await delay(25); assert.equal(f.sockets.length, 1);
  const g = fixture(t, { provider: { authorize: async () => ({ userId: randomUUID(), expiresAt: Date.now() + 10 }) } });
  await until(() => g.provider.state.status === 'rejected'); assert.equal(g.sockets.length, 0);
});
test('workspace/account/epoch mismatches cannot load another recovery or document', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit);
  f.sockets[0].control({ type: 'document', epoch: randomUUID(), kind: 'update', bytes: 2, sequence: '1', requestId: randomUUID() });
  assert.equal(f.provider.state.status, 'rejected'); assert.equal(f.provider.code.toString(), 'base');
  const storage = memory(); storage.setItem(recoveryKey(randomUUID(), randomUUID()), JSON.stringify([{ epoch: f.epoch, state: base64(Y.encodeStateAsUpdate(f.doc)), pending: [], code: 'secret', stdin: '', blocked: false }]));
  const g = fixture(t, { storage }); await until(() => g.provider.state.canEdit); assert.doesNotMatch(g.provider.recoveryDownload(), /secret/);
});
test('storage failure disables editing and keeps an exportable in-memory copy', async t => {
  const storage = memory(), f = fixture(t, { storage }); await until(() => f.provider.state.canEdit);
  storage.setItem = () => { throw Error('quota'); }; editText(f.provider.code, 'retain', f.provider.localOrigin);
  assert.equal(f.provider.state.recoveryError, true); assert.equal(f.provider.state.canEdit, false); assert.match(f.provider.recoveryDownload(), /retain/);
});
test('dispose during authorization and StrictMode-like recreate do not leak sockets or work', async t => {
  let authorize; const f = fixture(t, { provider: { authorize: () => new Promise(resolve => { authorize = resolve; }) } });
  f.provider.destroy(); authorize({ userId: f.accountId, expiresAt: Date.now() + 10000 }); await delay(15); assert.equal(f.sockets.length, 0);
  const g = fixture(t); await until(() => g.provider.state.canEdit); const count = g.frames.length; g.provider.destroy(); g.provider.destroy(); await delay(30);
  assert.equal(g.sockets[0].readyState, 3); assert.equal(g.frames.length, count);
});
test('fragment and update packet validation rejects unknown protocol kinds and trailing bytes', () => {
  assert.throws(() => readPacket(new Uint8Array([0, 0]))); assert.throws(() => readPacket(new Uint8Array([2, 1, 0, 9])));
});
test('missing ACK with received IDLE times out and reconnects without an authorization abort loop', async t => {
  const f = fixture(t, { provider: { timeoutMs: 80 } }); await until(() => f.provider.state.canEdit); f.holdAck(true);
  editText(f.provider.code, 'retry after lost ack', f.provider.localOrigin); await until(() => f.held.length);
  f.sockets[0].control({ type: 'idle' }); f.holdAck(false);
  await until(() => f.sockets.length === 2 && f.provider.state.status === 'saved'); assert.equal(f.provider.code.toString(), 'retry after lost ack');
});
test('quota failure retains account-scoped tab recovery across provider destruction', async t => {
  const storage = memory(), f = fixture(t, { storage }); await until(() => f.provider.state.canEdit);
  storage.setItem = () => { throw Error('quota'); }; editText(f.provider.code, 'survive unmount', f.provider.localOrigin); f.provider.destroy();
  const replacement = new CollaborationProvider({ accountId: f.accountId, workspaceId: f.workspaceId, storage, paceMs: 2,
    authorize: async () => ({ userId: f.accountId, expiresAt: Date.now() + 10000 }), connect: () => new f.sockets[0].constructor() });
  t.after(() => replacement.destroy()); replacement.start(); await until(() => replacement.code.toString() === 'survive unmount');
  assert.match(replacement.recoveryDownload(), /survive unmount/);
});
test('rejected recovery is exportable after reopen but is never automatically uploaded', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); f.reject(true);
  editText(f.provider.code, 'rejected copy', f.provider.localOrigin); await until(() => f.provider.state.status === 'rejected'); f.provider.destroy();
  const replacement = new CollaborationProvider({ accountId: f.accountId, workspaceId: f.workspaceId, storage: f.storage, paceMs: 2,
    authorize: async () => ({ userId: f.accountId, expiresAt: Date.now() + 10000 }), connect: () => new f.sockets[0].constructor() });
  t.after(() => replacement.destroy()); replacement.start(); await until(() => replacement.state.status === 'saved');
  assert.equal(replacement.code.toString(), 'base'); assert.match(replacement.recoveryDownload(), /rejected copy/); assert.equal(replacement.state.pending, 0);
});
test('negotiated smaller frame limits fragment safely and reject over-limit updates before upload', async t => {
  const f = fixture(t, { limits: { maxChunkBytes: 256, maxUpdateBytes: 524288, messagesPerSecond: 1000 } }); await until(() => f.provider.state.canEdit);
  editText(f.provider.code, 'x'.repeat(2500), f.provider.localOrigin); await until(() => f.provider.state.status === 'saved');
  assert.ok(f.frames.filter(frame => typeof frame !== 'string').length > 5); assert.ok(f.frames.filter(frame => typeof frame !== 'string').every(frame => frame.length <= 256));
  const g = fixture(t, { limits: { maxChunkBytes: 256, maxUpdateBytes: 64, messagesPerSecond: 1000 } }); await until(() => g.provider.state.canEdit);
  editText(g.provider.code, 'x'.repeat(1000), g.provider.localOrigin); await until(() => g.provider.state.status === 'rejected'); assert.equal(g.frames.length, 1);
});
test('session expiration disables editing, closes the socket and stops reconnect', async t => {
  const f = fixture(t, { ttl: 60 }); await until(() => f.provider.state.canEdit); await until(() => f.provider.state.status === 'rejected');
  assert.equal(f.provider.state.canEdit, false); assert.equal(f.sockets[0].readyState, 3); assert.equal(f.provider.recoveryDownload(), null);
});
test('member removal permits exporting prior edits for the verified account without granting new access', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); f.holdAck(true);
  editText(f.provider.code, 'member recovery', f.provider.localOrigin); f.sockets[0].drop(4403);
  assert.equal(f.provider.state.status, 'rejected'); assert.match(f.provider.recoveryDownload(), /member recovery/); assert.equal(f.provider.state.canEdit, false);
});
test('reopening as a viewer retains prior writer recovery without uploading or showing it as shared content', async t => {
  const options = {}, f = fixture(t, options); await until(() => f.provider.state.canEdit);
  editText(f.provider.code, 'writer offline copy', f.provider.localOrigin); f.provider.destroy(); options.role = 'viewer';
  const replacement = new CollaborationProvider({ accountId: f.accountId, workspaceId: f.workspaceId, storage: f.storage, paceMs: 2,
    authorize: async () => ({ userId: f.accountId, expiresAt: Date.now() + 10000 }), connect: () => new f.sockets[0].constructor() });
  t.after(() => replacement.destroy()); replacement.start(); await until(() => replacement.state.status === 'read-only');
  assert.equal(replacement.code.toString(), 'base'); assert.equal(replacement.state.pending, 0); assert.match(replacement.recoveryDownload(), /writer offline copy/);
  assert.match(f.storage.getItem(recoveryKey(f.accountId, f.workspaceId)), /writer offline copy/);
});
test('cold revoked membership can export prior account recovery without opening a socket', async t => {
  const f = fixture(t); await until(() => f.provider.state.canEdit); editText(f.provider.code, 'my prior edits', f.provider.localOrigin); f.provider.destroy();
  let connections = 0;
  const replacement = new CollaborationProvider({ accountId: f.accountId, workspaceId: f.workspaceId, storage: f.storage,
    authorize: async () => ({ userId: f.accountId, expiresAt: Date.now() + 10000, workspaceAllowed: false }), connect: () => { connections++; throw Error(); } });
  t.after(() => replacement.destroy()); replacement.start(); await until(() => replacement.state.status === 'rejected');
  assert.equal(connections, 0); assert.equal(replacement.code.toString(), ''); assert.match(replacement.recoveryDownload(), /my prior edits/);
});
test('browser preflight verifies matching account and membership; outages never grant access', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  const account = randomUUID(), workspace = randomUUID(); let member = true, authorized = true, outage = false;
  globalThis.fetch = async (url, init) => {
    assert.equal(init.credentials, 'include'); assert.equal(init.cache, 'no-store'); assert.equal(init.headers['x-workspace-account-id'], account);
    if (outage) throw Error('offline');
    return url === '/api/me' ? new Response(JSON.stringify({ user: { id: account }, expiresAt: new Date(Date.now() + 10000).toISOString() }), { status: authorized ? 200 : 401 })
      : new Response(JSON.stringify({ workspaces: member ? [{ id: workspace, role: 'viewer' }] : [] }));
  };
  const signal = new AbortController().signal;
  assert.equal((await authorizeBrowserWorkspace(account, workspace, signal)).workspaceAllowed, true);
  member = false; const revoked = await authorizeBrowserWorkspace(account, workspace, signal); assert.equal(revoked.userId, account); assert.equal(revoked.workspaceAllowed, false);
  authorized = false; assert.equal((await authorizeBrowserWorkspace(account, workspace, signal)).userId, ''); outage = true;
  await assert.rejects(authorizeBrowserWorkspace(account, workspace, signal));
});
test('different-epoch recovery for the same account and workspace remains export-only', async t => {
  const f = fixture(t), old = new Y.Doc({ gc: false }); t.after(() => old.destroy());
  old.getText('code').insert(0, 'old epoch edits'); old.getText('stdin'); const bytes = base64(Y.encodeStateAsUpdate(old));
  f.storage.setItem(recoveryKey(f.accountId, f.workspaceId), JSON.stringify([{ epoch: randomUUID(), state: bytes, pending: [bytes], code: 'old epoch edits', stdin: '', blocked: false }]));
  await until(() => f.provider.state.status === 'saved'); assert.equal(f.provider.code.toString(), 'base'); assert.equal(f.provider.state.pending, 0);
  assert.match(f.provider.recoveryDownload(), /old epoch edits/); assert.equal(f.frames.length, 1);
});
