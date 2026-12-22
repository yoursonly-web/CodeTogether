import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { writeSyncStep2 } from 'y-protocols/sync';
import { parentPort, workerData } from 'node:worker_threads';

// Pinned Yjs 13 adapter: reject pending causal state and inspect even deleted
// structs. No document created here is ever authoritative until PostgreSQL commits.
function text(value, max) {
  if (typeof value !== 'string' || /[\u0000\uD800-\uDFFF]/u.test(value) || Buffer.byteLength(value) > max) throw Error();
}
function apply(doc, bytes) {
  const decoded = Y.decodeUpdate(bytes);
  for (const item of decoded.structs) {
    if (item instanceof Y.Item && (!(item.content instanceof Y.ContentString || item.content instanceof Y.ContentDeleted)
      || (typeof item.parent === 'string' && !['code', 'stdin'].includes(item.parent)) || item.parentSub !== null)) throw Error();
  }
  const decoder = decoding.createDecoder(bytes);
  Y.readUpdate(decoder, doc, 'validation');
  if (decoding.hasContent(decoder)) throw Error();
}
let resync = false;
try {
  const { task, limits } = workerData;
  const doc = new Y.Doc({ gc: false });
  const code = doc.getText('code'), stdin = doc.getText('stdin');
  if (task.kind === 'initialize') {
    text(task.code, 65536); text(task.stdin, 16384);
    code.insert(0, task.code); stdin.insert(0, task.stdin);
  } else {
    apply(doc, task.state);
    if (task.kind === 'update') apply(doc, task.update);
  }
  if (doc.store.pendingStructs || doc.store.pendingDs) { resync = true; throw Error(); }
  if (doc.subdocs.size || doc.share.size !== 2) throw Error();
  let structs = 0, units = 0;
  if (doc.store.clients.size > limits.maxClients) throw Error();
  for (const values of doc.store.clients.values()) for (const item of values) {
    structs++; units += item.length;
    if (structs > limits.maxStructs || units > limits.maxUnits) throw Error();
    if (item instanceof Y.Item && (item.parent !== code && item.parent !== stdin)) throw Error();
  }
  const source = code.toString(), input = stdin.toString();
  text(source, 65536); text(input, 16384);
  const state = Y.encodeStateAsUpdate(doc);
  if (state.byteLength > limits.maxSnapshotBytes) throw Error();
  let reply;
  if (task.kind === 'sync') {
    const encoder = encoding.createEncoder(); writeSyncStep2(encoder, doc, task.vector); reply = encoding.toUint8Array(encoder);
  }
  parentPort.postMessage({ state, code: source, stdin: input, ...(reply ? { reply } : {}) });
  doc.destroy();
} catch { parentPort.postMessage({ invalid: true, resync }); }
