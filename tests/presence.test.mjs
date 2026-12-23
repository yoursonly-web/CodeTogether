import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as decoding from 'lib0/decoding';
import { BrowserPresence, groupParticipants, presenceColors, relativePosition } from '../apps/web/src/collaboration/presence.ts';
import { base64 } from '../apps/web/src/collaboration/recovery.ts';
import { clientPresence, presenceColors as serverColors } from '../apps/api/src/collaboration/presence-protocol.ts';

function fixture(t) {
  const account = randomUUID(), connection = randomUUID(), client = new BrowserPresence(account, () => {}), doc = new Y.Doc(); doc.clientID = 0;
  const server = new Awareness(doc); server.setLocalState(null); client.begin(7, connection);
  t.after(() => { client.destroy(); doc.destroy(); });
  const state = (id, userId = randomUUID(), cursor = null) => ({ user: { id: userId, connectionId: id === 7 ? connection : randomUUID(), name: 'Display <name>', role: id === 7 ? 'viewer' : 'editor', color: 2 }, cursor });
  const receive = (id, value, clock = 1) => {
    server.states.set(id, value); server.meta.set(id, { clock, lastUpdated: Date.now() });
    client.receive({ type: 'awareness', data: base64(encodeAwarenessUpdate(server, [id])) });
  };
  return { account, connection, client, state, receive };
}
test('initial awareness, grouping multiple tabs, roles and leave prune state and metadata', t => {
  const f = fixture(t); f.client.receive({ type: 'presence-members', clients: [7, 8, 9] });
  f.receive(7, f.state(7, f.account)); const other = randomUUID(); f.receive(8, f.state(8, other)); f.receive(9, f.state(9, other));
  assert.equal(groupParticipants(f.client.participants).length, 2); assert.equal(groupParticipants(f.client.participants).find(group => group.user.id === other).connections, 2);
  f.client.receive({ type: 'presence-members', clients: [7] }); assert.equal(f.client.participants.length, 1); assert.equal(f.client.awareness.meta.size, 1);
});
test('viewer awareness contains only owned cursor state and has bounded latest-only pacing', t => {
  const f = fixture(t); const update = f.client.next(4096); assert.equal(update.type, 'awareness');
  const decoder = decoding.createDecoder(Uint8Array.from(atob(update.data), char => char.charCodeAt(0)));
  assert.equal(decoding.readVarUint(decoder), 1); assert.equal(decoding.readVarUint(decoder), 7); decoding.readVarUint(decoder);
  assert.deepEqual(JSON.parse(decoding.readVarString(decoder)), { cursor: null }); assert.equal(f.client.next(4096), null);
  assert.deepEqual(clientPresence(update, 7).state, { cursor: null }); assert.deepEqual(presenceColors, serverColors);
});
test('stale and duplicate remote awareness cannot regress participant identity or grow tombstones', t => {
  const f = fixture(t); f.client.receive({ type: 'presence-members', clients: [7, 8] });
  const state = f.state(8); f.receive(8, state, 5);
  f.receive(8, { ...state, user: { ...state.user, name: 'Stale' } }, 4);
  f.receive(8, { ...state, user: { ...state.user, name: 'Duplicate clock' } }, 5);
  assert.equal(f.client.participants[0].user.name, state.user.name);
  for (let id = 9; id < 40; id++) { f.client.receive({ type: 'presence-members', clients: [7, id] }); f.receive(id, f.state(id), 1); }
  assert.equal(f.client.awareness.meta.size, 2); assert.equal(f.client.participants.length, 1);
});
test('identity, palette, email, oversize and malformed awareness responses fail closed', t => {
  const f = fixture(t); f.client.receive({ type: 'presence-members', clients: [7, 8] });
  assert.throws(() => f.receive(7, f.state(7, randomUUID())));
  for (const user of [{ ...f.state(8).user, color: 999 }, { ...f.state(8).user, email: 'private@example.test' }, { ...f.state(8).user, name: 'private@example.test' }]) assert.throws(() => f.receive(8, { user, cursor: null }));
  assert.throws(() => f.client.receive({ type: 'presence-members', clients: [7, 7] }));
  assert.throws(() => f.client.receive({ type: 'awareness', data: 'a'.repeat(10000) })); assert.ok(presenceColors.length === 8);
});
test('relative positions retain meaning under concurrent edits without mutating source or undo state', t => {
  const doc = new Y.Doc(); t.after(() => doc.destroy()); const code = doc.getText('code'); code.insert(0, 'hello');
  const anchor = base64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(code, 2)));
  code.insert(0, 'remote '); assert.equal(Y.createAbsolutePositionFromRelativePosition(relativePosition(anchor), doc).index, 9);
  const f = fixture(t); f.client.receive({ type: 'presence-members', clients: [7, 8] });
  const before = base64(Y.encodeStateAsUpdate(doc)); let mutations = 0; doc.on('update', () => mutations++);
  f.receive(8, f.state(8, randomUUID(), { field: 'code', anchor, head: anchor }));
  assert.equal(base64(Y.encodeStateAsUpdate(doc)), before); assert.equal(mutations, 0);
});
test('reset/reconnect removes old connection identities and preserves a newer local cursor on self echo', t => {
  const f = fixture(t); f.client.receive({ type: 'presence-members', clients: [7] });
  const doc = new Y.Doc(); t.after(() => doc.destroy()); const text = doc.getText('code'); text.insert(0, 'source');
  const position = base64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, 2))), cursor = { field: 'code', anchor: position, head: position };
  f.client.setCursor(cursor); f.receive(7, f.state(7, f.account), 30); assert.deepEqual(f.client.awareness.getLocalState(), { cursor });
  f.client.reset(); assert.equal(f.client.participants.length, 0); assert.equal(f.client.awareness.meta.size, 0); assert.equal(f.client.next(4096), null);
  f.client.begin(10, randomUUID()); assert.equal(f.client.awareness.meta.size, 1); assert.equal(f.client.participants.length, 0);
});
