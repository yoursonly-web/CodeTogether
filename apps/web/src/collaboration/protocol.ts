import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';

export const PROTOCOL = 'codetogether-collab-v2';
export const MAX_UPDATE = 524288;
export const MAX_PACKET = 2097152 + 16;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type Role = 'owner' | 'editor' | 'viewer';
export const isRole = (value: unknown): value is Role => ['owner', 'editor', 'viewer'].includes(value as string);
export const isSequence = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value);

export function packet(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageYjsUpdate); encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}
// Never use readSyncMessage: its step-1 handler would upload viewer state.
export function readPacket(bytes: Uint8Array): Uint8Array {
  if (bytes.length > MAX_PACKET) throw Error('Invalid document packet');
  const decoder = decoding.createDecoder(bytes), kind = decoding.readVarUint(decoder);
  const update = decoding.readVarUint8Array(decoder);
  if ((kind !== messageYjsSyncStep2 && kind !== messageYjsUpdate) || !update.length || decoding.hasContent(decoder)) throw Error('Invalid document packet');
  return update;
}
export async function hashUpdate(update: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(update));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
