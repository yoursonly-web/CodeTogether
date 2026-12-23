import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import { base64, unbase64 } from './recovery.ts';
import { isRole, UUID } from './protocol.ts';
import type { Role } from './protocol.ts';

export const presenceColors = ['#a3e4cd', '#91b9f0', '#e1bf77', '#c5a2f5', '#f29bb2', '#80d7e8', '#e9a773', '#b6d785'] as const;
export interface PresenceCursor { field: 'code' | 'stdin'; anchor: string; head: string }
export interface Participant { clientId: number; user: { id: string; connectionId: string; name: string; role: Role; color: number }; cursor: PresenceCursor | null }
const validId = (id: unknown): id is number => Number.isInteger(id) && (id as number) > 0 && (id as number) <= 0xffffffff;
export function relativePosition(value: unknown): Y.RelativePosition {
  if (typeof value !== 'string' || value.length > 32 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw Error('Invalid relative position');
  const bytes = unbase64(value), position = Y.decodeRelativePosition(bytes);
  if (bytes.length > 24 || base64(Y.encodeRelativePosition(position)) !== value || position.type !== null || ![-1, 0].includes(position.assoc)) throw Error('Invalid cursor encoding');
  return position;
}
export function readParticipant(clientId: number, value: unknown): Participant {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'cursor,user') throw Error('Invalid presence state');
  const state = value as Record<string, unknown>, user = state.user as Participant['user'];
  if (!user || typeof user !== 'object' || Object.keys(user).sort().join(',') !== 'color,connectionId,id,name,role'
    || typeof user.id !== 'string' || !user.id.length || user.id.length > 128 || !UUID.test(user.connectionId) || !isRole(user.role)
    || typeof user.name !== 'string' || [...user.name].length > 64 || !user.name.length || /[@\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(user.name)
    || !Number.isInteger(user.color) || user.color < 0 || user.color >= presenceColors.length) throw Error('Invalid participant identity');
  if (state.cursor !== null) {
    const cursor = state.cursor as PresenceCursor;
    if (!cursor || typeof cursor !== 'object' || Object.keys(cursor).sort().join(',') !== 'anchor,field,head' || !['code', 'stdin'].includes(cursor.field)) throw Error('Invalid selection');
    for (const key of ['anchor', 'head'] as const) { const position = relativePosition(cursor[key]); if (position.tname !== null && position.tname !== cursor.field) throw Error('Wrong cursor field'); }
  }
  return { clientId, user, cursor: state.cursor as PresenceCursor | null };
}

// Awareness uses a separate empty Y.Doc: it cannot enter content persistence,
// document-update listeners, the undo manager or account recovery records.
export class BrowserPresence {
  private doc = new Y.Doc();
  readonly awareness = new Awareness(this.doc);
  clientId = 0;
  private roster = new Set<number>();
  private catalog = new Map<number, Participant>();
  private cursor: PresenceCursor | null = null;
  private dirty = false;
  private suppress = false;
  private disposed = false;
  private lastSent = 0;
  private accountId: string;
  private connectionId = '';
  private notify: () => void;
  constructor(accountId: string, notify: () => void) {
    this.accountId = accountId; this.notify = notify; this.awareness.setLocalState(null);
    this.awareness.on('update', this.updated); this.awareness.on('change', this.changed);
  }
  get participants(): Participant[] { return [...this.catalog.values()].filter(item => item.clientId === this.clientId || this.awareness.getStates().has(item.clientId)); }
  begin(id: unknown, connectionId: string) {
    if (!validId(id) || this.clientId || !UUID.test(connectionId)) throw Error('Invalid presence handshake');
    this.clientId = id; this.connectionId = connectionId; this.awareness.clientID = id;
    this.awareness.states.clear(); this.awareness.meta.clear(); this.awareness.setLocalState({ cursor: this.cursor }); this.notify();
  }
  setCursor(cursor: PresenceCursor | null) {
    if (!this.clientId || this.disposed || JSON.stringify(cursor) === JSON.stringify(this.cursor)) return;
    this.cursor = cursor; this.awareness.setLocalState({ cursor });
  }
  private updated = (_change: unknown, origin: unknown) => { if (!this.suppress && origin === 'local' && this.clientId) this.dirty = true; };
  private changed = () => { if (!this.suppress && !this.disposed) this.notify(); };
  receive(input: Record<string, unknown>) {
    if (!this.clientId) throw Error('Presence handshake missing');
    if (input.type === 'presence-members') {
      if (Object.keys(input).sort().join(',') !== 'clients,type' || !Array.isArray(input.clients) || input.clients.length > 100 || !input.clients.every(validId)
        || new Set(input.clients).size !== input.clients.length || !input.clients.includes(this.clientId)) throw Error('Invalid presence roster');
      this.roster = new Set(input.clients);
      const removed = [...this.awareness.states.keys()].filter(id => id !== this.clientId && !this.roster.has(id));
      removeAwarenessStates(this.awareness, removed, 'server');
      for (const id of this.awareness.meta.keys()) if (!this.roster.has(id)) this.awareness.meta.delete(id);
      for (const id of this.catalog.keys()) if (!this.roster.has(id)) this.catalog.delete(id);
      this.notify(); return;
    }
    if (Object.keys(input).sort().join(',') !== 'data,type' || input.type !== 'awareness' || typeof input.data !== 'string' || input.data.length > 2048) throw Error('Invalid awareness response');
    const bytes = unbase64(input.data); if (base64(bytes) !== input.data || bytes.length > 1536) throw Error('Invalid awareness bytes');
    const decoder = decoding.createDecoder(bytes);
    if (decoding.readVarUint(decoder) !== 1) throw Error('Invalid presence count');
    const id = decoding.readVarUint(decoder), clock = decoding.readVarUint(decoder), state = JSON.parse(decoding.readVarString(decoder));
    if (decoding.hasContent(decoder) || !validId(id) || !this.roster.has(id) || !Number.isInteger(clock) || clock < 1 || clock > 1000000000) throw Error('Invalid presence update');
    const participant = readParticipant(id, state);
    if (id === this.clientId) {
      if (participant.user.id !== this.accountId || participant.user.connectionId !== this.connectionId) throw Error('Presence identity mismatch');
      // Canonical self metadata must not overwrite a newer local selection.
      const meta = this.awareness.meta.get(id)!; meta.clock = Math.max(meta.clock, clock); meta.lastUpdated = Date.now();
    } else {
      if ((this.awareness.meta.get(id)?.clock ?? 0) >= clock) return;
      applyAwarenessUpdate(this.awareness, bytes, 'server');
    }
    this.catalog.set(id, participant); this.notify();
  }
  next(maxFrameBytes: number): object | null {
    if (!this.clientId || !this.dirty || Date.now() - this.lastSent < 250) return null;
    const data = base64(encodeAwarenessUpdate(this.awareness, [this.clientId], new Map([[this.clientId, { cursor: this.cursor }]])));
    const message = { type: 'awareness', data };
    if (JSON.stringify(message).length > maxFrameBytes) { this.setCursor(null); return null; }
    this.dirty = false; this.lastSent = Date.now(); return message;
  }
  reset() {
    this.suppress = true; this.clientId = 0; this.cursor = null; this.dirty = false; this.lastSent = 0;
    this.awareness.setLocalState(null); this.awareness.states.clear(); this.awareness.meta.clear(); this.roster.clear(); this.catalog.clear();
    this.suppress = false; if (!this.disposed) this.notify();
  }
  destroy() {
    this.disposed = true; this.awareness.off('update', this.updated); this.awareness.off('change', this.changed); this.doc.destroy(); this.roster.clear(); this.catalog.clear();
  }
}
export function groupParticipants(participants: Participant[]) {
  const users = new Map<string, { user: Participant['user']; connections: number }>();
  for (const participant of participants) {
    const group = users.get(participant.user.id);
    if (group) group.connections++; else users.set(participant.user.id, { user: participant.user, connections: 1 });
  }
  return [...users.values()];
}
