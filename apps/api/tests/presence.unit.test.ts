import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { DocumentPeer } from '../src/collaboration/synchronization.js';
import { WorkspacePresence } from '../src/collaboration/presence.js';
import { clientPresence, decodePresence, displayName, encodePresence, participantColor, presenceColors, validCursor } from '../src/collaboration/presence-protocol.js';

function payload(id = 7, state: unknown = { cursor: null }, clock = 1) { return { type: 'awareness', data: Buffer.from(encodePresence([{ clientId: id, clock, state }])).toString('base64') }; }
test('awareness wire bodies interoperate with single connection ownership and reject identity overrides', () => {
  assert.deepEqual(clientPresence(payload(), 7).state, { cursor: null });
  for (const message of [payload(8), payload(7, { user: { id: 'owner' }, cursor: null }), payload(7, { cursor: null, role: 'owner' }), payload(7, null), { ...payload(), workspaceId: 'other' }]) assert.throws(() => clientPresence(message, 7));
  assert.throws(() => clientPresence({ type: 'awareness', data: Buffer.from(encodePresence([{ clientId: 7, clock: 1, state: { cursor: null } }, { clientId: 8, clock: 1, state: null }])).toString('base64') }, 7));
});
test('malformed, oversized, trailing, duplicate and excessive-clock awareness bodies are rejected', () => {
  for (const data of ['', '!!!', 'a'.repeat(1024), Buffer.from([1, 7]).toString('base64')]) assert.throws(() => clientPresence({ type: 'awareness', data }, 7));
  const bytes = encodePresence([{ clientId: 7, clock: 1, state: { cursor: null } }]);
  assert.throws(() => clientPresence({ type: 'awareness', data: Buffer.concat([bytes, Buffer.from([9])]).toString('base64') }, 7));
  assert.throws(() => clientPresence(payload(7, { cursor: null }, 1000000001), 7));
  assert.throws(() => decodePresence(encodePresence([{ clientId: 7, clock: 1, state: null }, { clientId: 7, clock: 1, state: null }]), 2));
});
test('relative cursor validation accepts both text roots and rejects unknown/nested/extra/oversized positions', () => {
  const doc = new Y.Doc(); const code = doc.getText('code'); code.insert(0, 'hello');
  try {
    const position = Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(code, 3))).toString('base64');
    assert.deepEqual(validCursor({ field: 'code', anchor: position, head: position }), { field: 'code', anchor: position, head: position });
    const end = Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(code, code.length))).toString('base64');
    assert.throws(() => validCursor({ field: 'stdin', anchor: end, head: end }));
    for (const cursor of [{ field: 'secret', anchor: position, head: position }, { field: 'code', anchor: position, head: position, user: 'x' }, { field: 'code', anchor: 'x'.repeat(500), head: end }]) assert.throws(() => validCursor(cursor));
  } finally { doc.destroy(); }
});
test('participant names are bounded text without email/bidi/control leakage; colors are stable and allowlisted', () => {
  assert.equal(displayName('person@example.test'), 'Participant'); assert.equal(displayName('  A\u202e\u0000 B  '), 'A B');
  assert.equal([...displayName('😀'.repeat(100))].length, 64); assert.equal(displayName(null), 'Participant');
  assert.equal(participantColor('account'), participantColor('account')); assert.ok(presenceColors[participantColor('account')]);
});
test('retired room broadcasts remain globally bounded and shutdown drains their work', async () => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); let starts = 0;
  const pool = { connect: async () => { starts++; await gate; throw Error('Disposable blocked connection'); } } as unknown as Pool;
  const service = new WorkspacePresence(pool, { send: async () => {}, control: () => {}, close: () => {} });
  const peers: DocumentPeer[] = [];
  try {
    for (let i = 0; i < 8; i++) { const peer = { id: randomUUID(), workspaceId: randomUUID(), principal: { userId: randomUUID(), sessionId: randomUUID(), expiresAt: Date.now() + 60000 }, role: 'owner', ready: true, removed: false, protocol: 'codetogether-collab-v2', documentReady: true } as DocumentPeer; peers.push(peer); service.join(peer); }
    await new Promise(resolve => setTimeout(resolve, 350)); assert.equal(starts, 4); assert.equal(service.pendingBroadcasts, 4);
    peers.forEach(peer => service.leave(peer)); assert.equal(service.metadataCount, 0); assert.equal(service.roomCount, 0);
    let drained = false; const shutdown = service.shutdown().then(() => { drained = true; });
    await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(drained, false); release(); await shutdown; assert.equal(service.pendingBroadcasts, 0);
  } finally { release(); await service.shutdown(); }
});
test('database failure closes presence transiently without accepting a document update', async () => {
  let ownId = 0, closed = 0;
  const pool = { connect: async () => { throw Error('Disposable database outage'); } } as unknown as Pool;
  const service = new WorkspacePresence(pool, { send: async () => {}, control: (_peer, data) => { ownId = (data as { clientId: number }).clientId; }, close: (_peer, code) => { closed = code; } });
  const peer = { id: randomUUID(), workspaceId: randomUUID(), principal: { userId: randomUUID(), sessionId: randomUUID(), expiresAt: Date.now() + 60000 }, role: 'viewer', ready: true, removed: false, protocol: 'codetogether-collab-v2', documentReady: true } as DocumentPeer;
  try { service.join(peer); await service.update(peer, payload(ownId)); assert.equal(closed, 1013); } finally { service.leave(peer); await service.shutdown(); }
});
