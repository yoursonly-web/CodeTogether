import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate, writeUpdate } from 'y-protocols/sync';
import { DocumentError, type DocumentLimits } from './documents.js';

// v2 retains the authenticated HELLO and bounded transport limits. WELCOME is
// followed by a document header and binary fragments of a Yjs sync-step-2.
// A client starts a packet with {type:'sync',requestId,epoch,bytes}, then sends
// binary fragments in order. CONTINUE reports offsets; final packets produce
// a diff, ACK or REJECT. Always wait for IDLE before the next client message:
// ACK means the writer COMMITted, while IDLE also releases delivery locks.
// All binary bodies are standard y-protocols sync packets, not arbitrary JSON
// document replacements. Generic y-websocket clients need a custom provider.
export const documentProtocol = 'codetogether-collab-v2';
export const maxBufferedProposals = 8 * 1024 * 1024;
export const uploadTimeoutMs = 30000;
export interface SyncRequest { requestId: string; epoch: string; bytes: number }
export function syncRequest(input: Record<string, unknown>, limits: DocumentLimits): SyncRequest {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (Object.keys(input).sort().join(',') !== 'bytes,epoch,requestId,type' || input.type !== 'sync'
    || typeof input.requestId !== 'string' || !uuid.test(input.requestId) || typeof input.epoch !== 'string' || !uuid.test(input.epoch)
    || !Number.isInteger(input.bytes) || (input.bytes as number) < 2 || (input.bytes as number) > limits.maxUpdateBytes + 16) throw new DocumentError(400, 'INVALID_SYNC_REQUEST');
  return input as unknown as SyncRequest;
}
// Parse the established Yjs wire envelope, never readSyncMessage: step 2 is a
// mutation too, and must take exactly the same authorization/durability path.
export function parseSyncPacket(bytes: Uint8Array, limits: DocumentLimits): { kind: 'read' | 'write'; data: Uint8Array } {
  try {
    const decoder = decoding.createDecoder(bytes);
    const type = decoding.readVarUint(decoder), data = decoding.readVarUint8Array(decoder);
    if (decoding.hasContent(decoder)) throw Error();
    if (type === messageYjsSyncStep1) {
      if (data.length > limits.maxClients * 16 + 16) throw Error();
      const vector = decoding.createDecoder(data), count = decoding.readVarUint(vector), clients = new Set<number>();
      if (count > limits.maxClients) throw Error();
      for (let i = 0; i < count; i++) {
        const client = decoding.readVarUint(vector), clock = decoding.readVarUint(vector);
        if (!Number.isSafeInteger(client) || client > 0xffffffff || !Number.isSafeInteger(clock) || clients.has(client)) throw Error();
        clients.add(client);
      }
      if (decoding.hasContent(vector)) throw Error();
      return { kind: 'read', data };
    }
    if ((type !== messageYjsSyncStep2 && type !== messageYjsUpdate) || !data.length || data.length > limits.maxUpdateBytes) throw Error();
    return { kind: 'write', data };
  } catch { throw new DocumentError(422, 'INVALID_SYNC_PACKET'); }
}
export function snapshotPacket(state: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageYjsSyncStep2); encoding.writeVarUint8Array(encoder, state);
  return encoding.toUint8Array(encoder);
}
export function updatePacket(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder(); writeUpdate(encoder, update); return encoding.toUint8Array(encoder);
}

// Includes persistence and outbound publication in the same ordering lane.
// No Y.Doc cache is mutated ahead of PostgreSQL: workers use disposable copies.
export class WorkspaceSyncQueue {
  private lanes = new Map<string, { tail: Promise<unknown>; pending: number }>();
  constructor(private readonly maxRooms = 50) {}
  get size() { return this.lanes.size; }
  get pendingCount() { return [...this.lanes.values()].reduce((sum, lane) => sum + lane.pending, 0); }
  run<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (!this.lanes.has(id) && this.lanes.size >= this.maxRooms) return Promise.reject(new DocumentError(503, 'SYNC_BUSY'));
    const lane = this.lanes.get(id) ?? { tail: Promise.resolve(), pending: 0 };
    if (lane.pending >= 5) return Promise.reject(new DocumentError(503, 'SYNC_BUSY'));
    this.lanes.set(id, lane); lane.pending++;
    const result = lane.tail.then(operation);
    lane.tail = result.catch(() => {});
    return result.finally(() => { lane.pending--; if (!lane.pending) this.lanes.delete(id); });
  }
  async drain() { await Promise.all([...this.lanes.values()].map(lane => lane.tail)); }
}
