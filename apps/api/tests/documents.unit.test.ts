import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { initializeDocument, reconstructDocument, validateDocumentUpdate, defaultDocumentLimits, readDocumentLimits } from '../src/collaboration/documents.js';

test('Yjs initialization/serialization/reconstruction preserves empty and multilingual code and stdin', async () => {
  for (const [code, stdin] of [['', ''], ['print("नमस्ते🙂")\r\n', '🙂\n42']]) {
    const snapshot = await initializeDocument(code, stdin);
    const restored = await reconstructDocument(snapshot.state);
    assert.equal(restored.code, code); assert.equal(restored.stdin, stdin);
    assert.deepEqual(restored.state, snapshot.state);
  }
});
test('source/stdin UTF-8 boundaries and unsupported text are enforced', async () => {
  const exact = await initializeDocument('🙂'.repeat(16384), 'a'.repeat(16384));
  assert.equal(exact.code.length, 32768);
  for (const [code, input] of [['x'.repeat(65537), ''], ['', 'x'.repeat(16385)], ['\0', ''], ['\ud800', '']]) await assert.rejects(initializeDocument(code, input));
});
test('isolated updates apply text and deletions without mutating their input snapshot', async () => {
  const base = await initializeDocument('abc', 'input'); const saved = base.state.slice();
  const doc = new Y.Doc(); Y.applyUpdate(doc, base.state);
  const vector = Y.encodeStateVector(doc); doc.getText('code').delete(0, 1); doc.getText('stdin').insert(0, 'new ');
  const update = Y.encodeStateAsUpdate(doc, vector);
  const result = await validateDocumentUpdate(base.state, update);
  assert.equal(result.code, 'bc'); assert.equal(result.stdin, 'new input'); assert.deepEqual(base.state, saved);
  const duplicate = await validateDocumentUpdate(result.state, update); assert.equal(duplicate.code, 'bc'); doc.destroy();
});
test('malformed, trailing, oversized and unresolved causal updates are rejected', async () => {
  const base = await initializeDocument('base', '');
  for (const update of [new Uint8Array(), new Uint8Array([255]), new Uint8Array([0, 0, 99]), new Uint8Array(524289)]) await assert.rejects(validateDocumentUpdate(base.state, update));
  const doc = new Y.Doc(); doc.getText('code').insert(0, 'missing'); const vector = Y.encodeStateVector(doc);
  doc.getText('code').insert(7, 'dependency'); await assert.rejects(validateDocumentUpdate(base.state, Y.encodeStateAsUpdate(doc, vector))); doc.destroy();
});
test('unexpected roots, maps, embeds, formatting and deleted unsupported types are rejected', async () => {
  const base = await initializeDocument('base', '');
  for (const mutate of [
    (doc: Y.Doc) => doc.getText('secret').insert(0, 'x'),
    (doc: Y.Doc) => doc.getMap('code').set('key', 'value'),
    (doc: Y.Doc) => doc.getText('code').insertEmbed(0, { html: 'x' }),
    (doc: Y.Doc) => doc.getText('code').insert(0, 'bold', { bold: true }),
    (doc: Y.Doc) => { const text = doc.getText('code'); text.insertEmbed(0, {}); text.delete(0, 1); },
  ]) {
    const doc = new Y.Doc({ gc: false }); mutate(doc);
    await assert.rejects(validateDocumentUpdate(base.state, Y.encodeStateAsUpdate(doc))); doc.destroy();
  }
});
test('binary/history/client/struct limits and worker deadline are bounded', async () => {
  await assert.rejects(initializeDocument('a'.repeat(2048), '', { ...defaultDocumentLimits, maxSnapshotBytes: 1024 }));
  const base = await initializeDocument('abc', '');
  await assert.rejects(reconstructDocument(base.state, { ...defaultDocumentLimits, maxStructs: 0 }));
  await assert.rejects(reconstructDocument(base.state, { ...defaultDocumentLimits, maxUnits: 2 }));
  await assert.rejects(reconstructDocument(base.state, { ...defaultDocumentLimits, maxClients: 0 }));
  await assert.rejects(reconstructDocument(base.state, { ...defaultDocumentLimits, timeoutMs: 1 }), /VALIDATION_TIMEOUT/);
});
test('resource configuration rejects invalid values and enforces the SQL snapshot ceiling', () => {
  assert.deepEqual(readDocumentLimits({}), defaultDocumentLimits);
  for (const env of [{ CRDT_MAX_SNAPSHOT_BYTES: '2097153' }, { CRDT_VALIDATION_CONCURRENCY: '0' }, { CRDT_MAX_UPDATE_BYTES: 'NaN' }]) assert.throws(() => readDocumentLimits(env));
});
test('validation admission rejects overload without allocating an unbounded worker queue', async () => {
  const first = initializeDocument('bounded', '', { ...defaultDocumentLimits, maxConcurrent: 1 });
  await assert.rejects(initializeDocument('excess', '', { ...defaultDocumentLimits, maxConcurrent: 1 }), /VALIDATION_BUSY/);
  assert.equal((await first).code, 'bounded');
});
