import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';

export const presenceColors = ['#a3e4cd', '#91b9f0', '#e1bf77', '#c5a2f5', '#f29bb2', '#80d7e8', '#e9a773', '#b6d785'] as const;
export const maxPresenceBytes = 384;
export const maxPresenceClock = 1000000000;
export interface PresenceCursor { field: 'code' | 'stdin'; anchor: string; head: string }
export interface PresenceState { cursor: PresenceCursor | null }
export interface PresenceRecord { clientId: number; clock: number; state: unknown }
export class PresenceError extends Error {}
export function decodePresence(bytes: Uint8Array, maxCount = 1): PresenceRecord[] {
  const decoder = decoding.createDecoder(bytes), count = decoding.readVarUint(decoder);
  if (count > maxCount) throw new PresenceError('Invalid awareness count');
  const result: PresenceRecord[] = [], ids = new Set<number>();
  for (let i = 0; i < count; i++) {
    const clientId = decoding.readVarUint(decoder), clock = decoding.readVarUint(decoder);
    if (!Number.isInteger(clientId) || clientId < 1 || clientId > 0xffffffff || !Number.isInteger(clock) || clock < 0 || clock > maxPresenceClock || ids.has(clientId)) throw new PresenceError('Invalid awareness identity');
    ids.add(clientId); result.push({ clientId, clock, state: JSON.parse(decoding.readVarString(decoder)) });
  }
  if (decoding.hasContent(decoder)) throw new PresenceError('Trailing awareness data');
  return result;
}
export function encodePresence(records: PresenceRecord[]) {
  const encoder = encoding.createEncoder(); encoding.writeVarUint(encoder, records.length);
  for (const record of records) {
    encoding.writeVarUint(encoder, record.clientId); encoding.writeVarUint(encoder, record.clock);
    encoding.writeVarString(encoder, JSON.stringify(record.state));
  }
  return encoding.toUint8Array(encoder);
}
export function presenceBytes(value: unknown, maxBytes = maxPresenceBytes): Uint8Array {
  if (typeof value !== 'string' || !value.length || value.length > Math.ceil(maxBytes / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new PresenceError('Invalid awareness encoding');
  const bytes = new Uint8Array(Buffer.from(value, 'base64'));
  if (bytes.length > maxBytes || Buffer.from(bytes).toString('base64') !== value) throw new PresenceError('Invalid awareness size');
  return bytes;
}
export function validCursor(value: unknown): PresenceCursor | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PresenceError('Invalid cursor');
  const cursor = value as Record<string, unknown>;
  if (Object.keys(cursor).sort().join(',') !== 'anchor,field,head' || (cursor.field !== 'code' && cursor.field !== 'stdin')) throw new PresenceError('Invalid cursor fields');
  for (const key of ['anchor', 'head']) {
    const bytes = presenceBytes(cursor[key], 24), relative = Y.decodeRelativePosition(bytes);
    if (relative.type !== null || (relative.tname !== null && relative.tname !== cursor.field) || ![-1, 0].includes(relative.assoc)
      || (relative.item !== null && (!Number.isSafeInteger(relative.item.clock) || relative.item.clock > 1000000000 || relative.item.client > 0xffffffff))
      || !Buffer.from(Y.encodeRelativePosition(relative)).equals(Buffer.from(bytes))) throw new PresenceError('Invalid relative cursor');
  }
  return cursor as unknown as PresenceCursor;
}
export function clientPresence(input: Record<string, unknown>, expectedId: number): PresenceRecord & { state: PresenceState } {
  if (Object.keys(input).sort().join(',') !== 'data,type' || input.type !== 'awareness') throw new PresenceError('Invalid awareness fields');
  const records = decodePresence(presenceBytes(input.data));
  if (records.length !== 1 || records[0].clientId !== expectedId) throw new PresenceError('Foreign awareness identity');
  const record = records[0], state = record.state;
  if (!state || typeof state !== 'object' || Array.isArray(state) || Object.keys(state).join(',') !== 'cursor') throw new PresenceError('Identity fields are server-owned');
  return { ...record, state: { cursor: validCursor((state as PresenceState).cursor) } };
}
export function displayName(value: unknown): string {
  if (typeof value !== 'string') return 'Participant';
  const bounded = value.slice(0, 256);
  if (bounded.includes('@')) return 'Participant';
  return [...bounded.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/gu, '').replace(/\s+/g, ' ').trim()].slice(0, 64).join('') || 'Participant';
}
export function participantColor(id: string): number {
  let hash = 0; for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return hash % presenceColors.length;
}
