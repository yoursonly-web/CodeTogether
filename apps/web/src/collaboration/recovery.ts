import { UUID } from './protocol.ts';

export interface Recovery {
  epoch: string; state: string; pending: string[]; code: string; stdin: string; blocked: boolean;
}
export type RecoveryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
// A storage/quota failure must not destroy the only copy when a component unmounts.
// Tab memory is keyed by verified account/workspace and never enumerated across accounts.
const tabRecovery = new Map<string, string>();
export function retainTabRecovery(key: string, value: string | null) {
  if (value === null) { tabRecovery.delete(key); return; }
  const otherBytes = [...tabRecovery].reduce((sum, [candidate, raw]) => sum + (candidate === key ? 0 : raw.length), 0);
  if (otherBytes + value.length > 32 * 1024 * 1024) throw Error('Tab recovery limit');
  tabRecovery.set(key, value);
}
export const recoveryKey = (account: string, workspace: string) => `codetogether.collaboration.v1:${encodeURIComponent(account)}:${workspace}`;
export function base64(bytes: Uint8Array): string {
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) result += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(result);
}
export function unbase64(value: string): Uint8Array { return Uint8Array.from(atob(value), char => char.charCodeAt(0)); }
export function readRecovery(storage: RecoveryStorage, account: string, workspace: string): Recovery[] {
  const key = recoveryKey(account, workspace);
  const raw = tabRecovery.get(key) ?? storage.getItem(key);
  if (!raw) return [];
  if (raw.length > 8 * 1024 * 1024) throw Error('Recovery storage exceeds its limit');
  const records: unknown = JSON.parse(raw);
  if (!Array.isArray(records) || records.length > 8 || records.some(record => !record || !UUID.test(record.epoch)
    || typeof record.state !== 'string' || !Array.isArray(record.pending) || record.pending.length > 256
    || record.pending.some((value: unknown) => typeof value !== 'string') || typeof record.code !== 'string'
    || typeof record.stdin !== 'string' || typeof record.blocked !== 'boolean')) throw Error('Invalid recovery storage');
  return records;
}
