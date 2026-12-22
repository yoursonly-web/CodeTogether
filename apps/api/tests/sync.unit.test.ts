import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { writeSyncStep1, readSyncMessage } from 'y-protocols/sync';
import { defaultDocumentLimits, synchronizeDocument, initializeDocument } from '../src/collaboration/documents.js';
import { parseSyncPacket, snapshotPacket, updatePacket, syncRequest, WorkspaceSyncQueue, maxBufferedProposals, uploadTimeoutMs } from '../src/collaboration/sync-protocol.js';
import { DocumentSynchronization, type DocumentPeer } from '../src/collaboration/synchronization.js';

test('sync envelopes interoperate with stable y-protocols without applying client mutations', async () => {
  const initial = await initializeDocument('source', 'input');
  const client = new Y.Doc(), response = encoding.createEncoder();
  readSyncMessage(decoding.createDecoder(snapshotPacket(initial.state)), response, client, 'server');
  assert.equal(client.getText('code').toString(), 'source');
  const step1 = encoding.createEncoder(); writeSyncStep1(step1, client);
  const parsed = parseSyncPacket(encoding.toUint8Array(step1), defaultDocumentLimits); assert.equal(parsed.kind, 'read');
  const differential = await synchronizeDocument(initial.state, parsed.data);
  assert.ok(differential.reply); assert.equal(parseSyncPacket(differential.reply!, defaultDocumentLimits).kind, 'write');
  assert.equal(parseSyncPacket(updatePacket(new Uint8Array([0, 0])), defaultDocumentLimits).kind, 'write'); client.destroy();
});
test('sync parsing rejects unknown types, trailing data, malformed vectors and oversized updates', () => {
  const encode = (type: number, data: Uint8Array) => { const e = encoding.createEncoder(); encoding.writeVarUint(e, type); encoding.writeVarUint8Array(e, data); return encoding.toUint8Array(e); };
  for (const bytes of [new Uint8Array(), new Uint8Array([255]), encode(9, new Uint8Array()), new Uint8Array([2, 2, 0, 0, 9]), encode(0, new Uint8Array([255])), encode(2, new Uint8Array(524289)), encode(0, new Uint8Array([2, 1, 0, 1, 0]))])
    assert.throws(() => parseSyncPacket(bytes, defaultDocumentLimits), /INVALID_SYNC_PACKET/);
  const request = { type: 'sync', requestId: randomUUID(), epoch: randomUUID(), bytes: 4 };
  assert.equal(syncRequest(request, defaultDocumentLimits).bytes, 4);
  for (const extra of [{ bytes: 524305 }, { bytes: -1 }, { requestId: 'spoof' }, { workspaceId: randomUUID() }, { identity: 'owner' }])
    assert.throws(() => syncRequest({ ...request, ...extra }, defaultDocumentLimits));
});
test('workspace lanes serialize failures and successes without blocking other rooms or growing unbounded', async () => {
  const queue = new WorkspaceSyncQueue(), events: string[] = [];
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const first = queue.run('a', async () => { events.push('first'); await gate; });
  const rest = Array.from({ length: 4 }, (_, i) => queue.run('a', async () => { events.push(String(i)); if (i === 1) throw Error('expected'); }));
  const settled = Promise.allSettled(rest);
  await assert.rejects(queue.run('a', async () => {}), /SYNC_BUSY/);
  await queue.run('b', async () => { events.push('other'); }); assert.deepEqual(events, ['first', 'other']);
  release(); await first; const results = await settled;
  assert.equal(results.filter(r => r.status === 'rejected').length, 1); assert.deepEqual(events, ['first', 'other', '0', '1', '2', '3']);
  await queue.drain(); assert.equal(queue.size, 0);
});
test('partial-upload memory is globally bounded and released on disconnect and timeout', async t => {
  const peers: DocumentPeer[] = []; let closed = 0;
  const service = new DocumentSynchronization({} as Pool, { peers: () => peers, send: () => {}, bytes: async () => {}, close: peer => { peer.removed = true; service.release(peer); closed++; }, maxChunk: 4096 });
  const make = (): DocumentPeer => ({ id: randomUUID(), workspaceId: randomUUID(), principal: { userId: randomUUID(), sessionId: randomUUID(), expiresAt: Date.now() + 86400000 }, role: 'editor', ready: true, removed: false, protocol: 'codetogether-collab-v2' });
  try {
    let rejected = 0;
    for (let i = 0; i < 20; i++) {
      const peer = make(); peers.push(peer);
      try { await service.begin(peer, { type: 'sync', requestId: randomUUID(), epoch: randomUUID(), bytes: 524304 }); }
      catch { rejected++; }
    }
    assert.ok(rejected > 0); assert.ok(service.bufferedBytes <= maxBufferedProposals);
    for (const peer of peers) service.release(peer); assert.equal(service.bufferedBytes, 0);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const peer = make(); await service.begin(peer, { type: 'sync', requestId: randomUUID(), epoch: randomUUID(), bytes: 20 });
    t.mock.timers.tick(uploadTimeoutMs + 1); assert.equal(closed, 1); assert.equal(service.bufferedBytes, 0);
  } finally { for (const peer of peers) service.release(peer); }
});
test('retired workspace lanes remain globally bounded until their in-flight work completes', async () => {
  const queue = new WorkspaceSyncQueue(1);
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const retired = queue.run('retired', () => gate);
  await assert.rejects(queue.run('new-room', async () => {}), /SYNC_BUSY/); assert.equal(queue.size, 1);
  release(); await retired;
  await queue.run('new-room', async () => {}); assert.equal(queue.size, 0);
});
