import * as Y from 'yjs';
import { byteLength, MAX_INPUT_BYTES, MAX_SOURCE_BYTES } from '../model.ts';
import { hashUpdate, isRole, isSequence, MAX_PACKET, MAX_UPDATE, packet, PROTOCOL, readPacket, UUID } from './protocol.ts';
import type { Role } from './protocol.ts';
import { base64, readRecovery, recoveryKey, retainTabRecovery, unbase64 } from './recovery.ts';
import type { Recovery, RecoveryStorage } from './recovery.ts';
import { BrowserPresence } from './presence.ts';

export interface CollaborationSocket {
  readyState: number; bufferedAmount: number; binaryType: string;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string | Uint8Array): void; close(code?: number, reason?: string): void;
}
export interface ProviderOptions {
  accountId: string; workspaceId: string;
  authorize: (signal: AbortSignal) => Promise<{ userId: string; expiresAt: number; workspaceAllowed?: boolean }>;
  connect: () => CollaborationSocket; storage: RecoveryStorage;
  paceMs?: number; retryMs?: number; timeoutMs?: number;
}
export interface CollaborationState {
  status: 'connecting' | 'synchronizing' | 'pending' | 'saved' | 'disconnected' | 'rejected' | 'read-only';
  role: Role | null; canEdit: boolean; pending: number; message: string; recoveryError: boolean; recoveries: number;
}
interface Pending { id: string; bytes: Uint8Array }
interface Flight { requestId: string; epoch: string; hash: string; entries: Pending[]; bytes: Uint8Array; offset: number; confirmed: number; begun: boolean }
interface Receiving { epoch: string; kind: string; bytes: Uint8Array; offset: number }

export class CollaborationProvider {
  readonly doc = new Y.Doc({ gc: false });
  readonly code = this.doc.getText('code');
  readonly stdin = this.doc.getText('stdin');
  readonly localOrigin = {};
  readonly remoteOrigin = {};
  readonly undoManager = new Y.UndoManager([this.code, this.stdin], { trackedOrigins: new Set([this.localOrigin]), captureTimeout: 0 });
  readonly presence: BrowserPresence;
  private connectionId = '';
  epoch = '';
  private options: ProviderOptions;
  private socket?: CollaborationSocket;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;
  private authTimer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private disposed = false;
  private started = false;
  private authorized = false;
  private identityVerified = false;
  private expiresAt = 0;
  private initialized = false;
  private welcomed = false;
  private synced = false;
  private idle = false;
  private hashing = false;
  private halted = false;
  private sentAt = 0;
  private waitingSince = 0;
  private attempts = 0;
  private chunkSize = 4096;
  private maxUpdate = MAX_UPDATE;
  private pace = 80;
  private pending: Pending[] = [];
  private flight?: Flight;
  private receiving?: Receiving;
  private records: Recovery[] = [];
  private recoveryReadable = true;
  private listeners = new Set<() => void>();
  private value: CollaborationState = { status: 'connecting', role: null, canEdit: false, pending: 0, message: '', recoveryError: false, recoveries: 0 };
  constructor(options: ProviderOptions) {
    if (!UUID.test(options.workspaceId) || !options.accountId) throw Error('Invalid collaboration identity');
    this.options = options;
    this.presence = new BrowserPresence(options.accountId, () => this.emit());
    this.pace = options.paceMs ?? 80;
    this.doc.on('update', this.changed);
  }
  get state(): CollaborationState { return this.value; }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private emit(patch: Partial<CollaborationState> = {}) {
    this.value = { ...this.value, ...patch };
    const canEdit = !this.disposed && !this.halted && !this.value.recoveryError && this.authorized && this.synced
      && Date.now() < this.expiresAt && this.value.role !== null && this.value.role !== 'viewer' && this.socket?.readyState === 1;
    this.value = { ...this.value, canEdit, pending: this.pending.length, recoveries: this.identityVerified ? this.records.length : 0 };
    this.listeners.forEach(listener => listener());
  }
  start() {
    if (this.started || this.disposed) return;
    this.started = true;
    this.timer = setInterval(() => this.tick(), this.options.paceMs ?? 80);
    void this.open();
  }
  private async open() {
    if (this.disposed || this.halted) return;
    const generation = ++this.generation;
    this.authorized = false; this.welcomed = false; this.synced = false; this.idle = false;
    this.identityVerified = false;
    this.waitingSince = 0;
    this.flight = undefined; this.receiving = undefined; this.hashing = false;
    this.presence.reset();
    const controller = new AbortController(); this.controller = controller;
    this.emit({ status: 'connecting' });
    const authTimer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 10000); this.authTimer = authTimer;
    try {
      const identity = await this.options.authorize(controller.signal);
      if (generation !== this.generation || this.disposed) return;
      if (identity.userId !== this.options.accountId || !Number.isFinite(identity.expiresAt) || identity.expiresAt <= Date.now()) {
        this.fail('Account or workspace access changed. Reopen after checking your sign-in and membership.'); return;
      }
      this.expiresAt = identity.expiresAt;
      this.identityVerified = true;
      if (!this.initialized) {
        try { this.records = readRecovery(this.options.storage, this.options.accountId, this.options.workspaceId); }
        catch { this.recoveryReadable = false; this.emit({ recoveryError: true, message: 'Recovery storage is unavailable or invalid. Editing is disabled.' }); }
      }
      if (identity.workspaceAllowed === false) { this.fail('Workspace access was revoked. Your prior recovery copies remain available for download.'); return; }
      const socket = this.options.connect(); this.socket = socket; socket.binaryType = 'arraybuffer';
      this.waitingSince = Date.now();
      socket.onopen = () => {
        if (!this.current(socket, generation)) return;
        this.send({ type: 'hello', accountId: this.options.accountId, presence: 1 });
      };
      socket.onmessage = event => {
        if (!this.current(socket, generation)) return;
        try { this.receive(event.data); } catch { this.fail('Invalid synchronization response. Recovery has been retained.'); }
      };
      socket.onerror = () => { if (this.current(socket, generation)) this.disconnected(1006); };
      socket.onclose = event => { if (this.current(socket, generation)) this.disconnected(event.code); };
    } catch {
      if (generation === this.generation && !this.disposed) this.disconnected(1006);
    } finally { clearTimeout(authTimer); if (this.authTimer === authTimer) this.authTimer = undefined; }
  }
  private current(socket: CollaborationSocket, generation: number) { return !this.disposed && this.socket === socket && this.generation === generation; }
  private detach() {
    const socket = this.socket; this.socket = undefined;
    if (socket) { socket.onopen = null; socket.onmessage = null; socket.onclose = null; socket.onerror = null; socket.close(); }
  }
  private disconnected(code: number) {
    ++this.generation; this.controller?.abort(); this.detach();
    clearTimeout(this.authTimer);
    this.synced = false; this.authorized = false; this.receiving = undefined; this.flight = undefined;
    this.presence.reset();
    this.waitingSince = 0;
    if (code === 4401) this.identityVerified = false;
    this.emit({ status: 'disconnected', message: 'Disconnected. Unconfirmed edits remain in account-scoped recovery.' });
    if ([1008, 4401, 4403, 4409].includes(code)) {
      this.halted = true;
      this.emit({ status: 'rejected', message: 'Connection access was refused or revoked. Reopen after checking your account and access.' });
      return;
    }
    clearTimeout(this.retry);
    if (!this.disposed && !this.halted) {
      const delay = Math.min(15000, (this.options.retryMs ?? 600) * 2 ** Math.min(this.attempts++, 5));
      this.retry = setTimeout(() => void this.open(), delay + Math.random() * delay * 0.2);
    }
  }
  private send(data: object | Uint8Array) {
    if (!this.socket || this.socket.readyState !== 1) return;
    this.idle = false; this.sentAt = this.waitingSince = Date.now();
    try { this.socket.send(data instanceof Uint8Array ? data : JSON.stringify(data)); }
    catch { this.disconnected(1006); }
  }
  private receive(data: unknown) {
    if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      const receiving = this.receiving;
      if (!receiving || !bytes.length || bytes.length > 4096 || receiving.offset + bytes.length > receiving.bytes.length) throw Error();
      receiving.bytes.set(bytes, receiving.offset); receiving.offset += bytes.length;
      if (receiving.offset === receiving.bytes.length) {
        this.receiving = undefined;
        Y.applyUpdate(this.doc, readPacket(receiving.bytes), this.remoteOrigin);
        if (receiving.kind === 'snapshot') {
          this.initialized = true; this.synced = true; this.attempts = 0;
          this.restore(); this.undoManager.clear();
        }
        this.persist(); this.refreshStatus();
      }
      return;
    }
    if (typeof data !== 'string' || data.length > 4096) throw Error();
    const input = JSON.parse(data) as Record<string, unknown>;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error();
    switch (input.type) {
      case 'welcome': {
        if (this.welcomed || input.protocol !== PROTOCOL || input.workspaceId !== this.options.workspaceId || input.userId !== this.options.accountId
          || !isRole(input.role) || typeof input.epoch !== 'string' || !UUID.test(input.epoch) || !isSequence(input.sequence)
          || input.mutations !== (input.role !== 'viewer')) throw Error();
        if (this.epoch && this.epoch !== input.epoch) { this.fail('Document epoch changed. Download recovery and reopen this workspace.'); return; }
        this.epoch = input.epoch; this.welcomed = true; this.authorized = true;
        this.connectionId = typeof input.connectionId === 'string' ? input.connectionId : '';
        if (input.limits !== undefined) {
          const limits = input.limits as Record<string, number>;
          if (!limits || !Number.isInteger(limits.maxChunkBytes) || limits.maxChunkBytes < 256 || limits.maxChunkBytes > 4096
            || !Number.isInteger(limits.maxUpdateBytes) || limits.maxUpdateBytes < 64 || limits.maxUpdateBytes > MAX_UPDATE
            || !Number.isInteger(limits.messagesPerSecond) || limits.messagesPerSecond < 1 || limits.messagesPerSecond > 1000) throw Error();
          this.chunkSize = limits.maxChunkBytes; this.maxUpdate = limits.maxUpdateBytes;
          this.pace = Math.max(this.options.paceMs ?? 80, Math.ceil(1500 / limits.messagesPerSecond));
        }
        this.value = { ...this.value, role: input.role };
        this.emit({ status: 'synchronizing' }); break;
      }
      case 'document':
        if (!this.welcomed || this.receiving || input.epoch !== this.epoch || !isSequence(input.sequence) || !UUID.test(String(input.requestId))
          || !['snapshot', 'diff', 'update'].includes(String(input.kind)) || (!this.synced && input.kind !== 'snapshot')
          || !Number.isInteger(input.bytes) || (input.bytes as number) < 2 || (input.bytes as number) > MAX_PACKET) throw Error();
        this.receiving = { epoch: this.epoch, kind: String(input.kind), bytes: new Uint8Array(input.bytes as number), offset: 0 }; break;
      case 'idle':
        if (!this.welcomed || this.receiving) throw Error();
        this.idle = true;
        // A lost ACK must still time out even when the flow-control IDLE arrived.
        if (!this.flight || this.flight.offset !== this.flight.bytes.length) this.waitingSince = 0;
        this.refreshStatus(); break;
      case 'continue':
        if (!this.flight || input.requestId !== this.flight.requestId || input.offset !== this.flight.offset) throw Error();
        this.flight.confirmed = input.offset as number; break;
      case 'ack': {
        const flight = this.flight;
        // Old, unrelated or forged acknowledgements cannot clean newer edits.
        if (!flight || input.requestId !== flight.requestId || input.epoch !== flight.epoch || input.updateHash !== flight.hash || !isSequence(input.sequence)) break;
        if (flight.offset !== flight.bytes.length) throw Error();
        const accepted = new Set(flight.entries);
        this.pending = this.pending.filter(entry => !accepted.has(entry)); this.flight = undefined;
        this.persist(); this.refreshStatus(); break;
      }
      case 'role':
        if (!this.welcomed || !isRole(input.role)) throw Error();
        this.value = { ...this.value, role: input.role };
        if (input.role === 'viewer' && this.pending.length) this.fail('Write access changed. Unconfirmed edits are retained for recovery.');
        else this.refreshStatus();
        break;
      case 'reject':
        if (typeof input.code !== 'string' || (input.requestId !== undefined && input.requestId !== this.flight?.requestId)) throw Error();
        if (input.code === 'RETRY_LATER') { this.disconnected(1013); break; }
        this.fail(`Update rejected (${input.code}). Download recovery before reopening.`); break;
      case 'pong': break;
      case 'presence-ready':
        if (!this.welcomed || !this.synced || input.version !== 1 || Object.keys(input).sort().join(',') !== 'clientId,type,version') throw Error();
        this.presence.begin(input.clientId, this.connectionId); break;
      case 'presence-members': case 'awareness':
        this.presence.receive(input); break;
      default: throw Error();
    }
  }
  private refreshStatus() {
    if (this.halted || !this.authorized) { this.emit(); return; }
    this.emit({ status: !this.synced || !this.idle ? (this.pending.length ? 'pending' : 'synchronizing')
      : this.value.role === 'viewer' ? 'read-only' : this.pending.length ? 'pending' : 'saved', message: this.value.recoveryError ? this.value.message : '' });
  }
  private tick() {
    if (this.disposed || this.halted) return;
    if (this.authorized && Date.now() >= this.expiresAt) { this.disconnected(4401); return; }
    if (this.waitingSince && Date.now() - this.waitingSince > (this.options.timeoutMs ?? 12000)) { this.disconnected(1006); return; }
    if (!this.synced || !this.idle || !this.authorized || this.receiving || this.socket?.readyState !== 1) return;
    if (this.socket.bufferedAmount > 65536) { this.disconnected(4408); return; }
    if (this.socket.bufferedAmount > 0 || Date.now() - this.sentAt < this.pace) return;
    const flight = this.flight;
    if (flight) {
      if (!flight.begun) { flight.begun = true; this.send({ type: 'sync', requestId: flight.requestId, epoch: flight.epoch, bytes: flight.bytes.length }); }
      else if (flight.offset < flight.bytes.length && flight.confirmed === flight.offset) {
        const end = Math.min(flight.offset + this.chunkSize, flight.bytes.length), chunk = flight.bytes.subarray(flight.offset, end);
        flight.offset = end; this.send(chunk);
      }
      return;
    }
    const presence = this.presence.next(this.chunkSize);
    if (presence) { this.send(presence); return; }
    if (this.value.role === 'viewer') { if (Date.now() - this.sentAt > 10000) this.send({ type: 'ping' }); return; }
    if (this.pending.length && !this.hashing) { void this.prepare(); return; }
    if (!this.pending.length && Date.now() - this.sentAt > 10000) this.send({ type: 'ping' });
  }
  private async prepare() {
    this.hashing = true;
    const generation = this.generation, entries = [...this.pending], epoch = this.epoch;
    try {
      const update = Y.mergeUpdates(entries.map(entry => entry.bytes));
      if (update.length > this.maxUpdate || (Math.ceil((update.length + 16) / this.chunkSize) + 1) * this.pace > 25000) {
        this.fail('Unconfirmed update exceeds the collaboration upload limits. Download recovery.'); return;
      }
      const hash = await hashUpdate(update);
      if (this.disposed || generation !== this.generation || this.halted || this.value.role === 'viewer') return;
      this.flight = { requestId: crypto.randomUUID(), epoch, entries, hash, bytes: packet(update), offset: 0, confirmed: -1, begun: false };
    } catch { if (!this.disposed && generation === this.generation) this.fail('Could not prepare a safe update. Download recovery.'); }
    finally { if (generation === this.generation) this.hashing = false; }
  }
  private changed = (update: Uint8Array, origin: unknown) => {
    if (origin === this.remoteOrigin || this.disposed) return;
    this.pending.push({ id: crypto.randomUUID(), bytes: new Uint8Array(update) });
    if (!this.state.canEdit || this.pending.length > 256 || this.pending.reduce((sum, entry) => sum + entry.bytes.length, 0) > 1024 * 1024
      || byteLength(this.code.toString()) > MAX_SOURCE_BYTES || byteLength(this.stdin.toString()) > MAX_INPUT_BYTES
      || /[\u0000\uD800-\uDFFF]/u.test(this.code.toString() + this.stdin.toString())) {
      this.fail('Edit could not be synchronized safely or exceeds a document limit. Download recovery.'); return;
    }
    this.persist(); this.refreshStatus();
  };
  private restore() {
    if (this.pending.length) return;
    const record = this.records.find(record => record.epoch === this.epoch && !record.blocked);
    if (!record || this.value.recoveryError) return;
    if (this.value.role === 'viewer') { record.blocked = true; return; }
    try {
      const state = unbase64(record.state);
      if (state.length > MAX_PACKET || record.pending.some(value => value.length > MAX_UPDATE * 2)) throw Error();
      Y.applyUpdate(this.doc, state, this.remoteOrigin);
      this.pending = record.pending.map(value => ({ id: crypto.randomUUID(), bytes: unbase64(value) }));
    } catch { record.blocked = true; this.fail('Recovery cannot be safely synchronized. Download the recovery copy.'); }
  }
  private persist() {
    if (!this.epoch || !this.initialized || !this.recoveryReadable) return;
    // Other epochs and rejected copies remain separate and are never uploaded.
    this.records = this.records.filter(record => record.epoch !== this.epoch || record.blocked);
    if (this.pending.length) {
      const record = { epoch: this.epoch, state: base64(Y.encodeStateAsUpdate(this.doc)), pending: this.pending.map(entry => base64(entry.bytes)),
        code: this.code.toString(), stdin: this.stdin.toString(), blocked: this.halted };
      // A rejected replica is retained once, rather than growing copies on every render.
      this.records = this.records.filter(old => !(old.epoch === record.epoch && old.code === record.code && old.stdin === record.stdin));
      this.records.push(record);
    }
    try {
      const key = recoveryKey(this.options.accountId, this.options.workspaceId), raw = JSON.stringify(this.records);
      if (this.records.length > 8 || raw.length > 8 * 1024 * 1024) throw Error();
      retainTabRecovery(key, this.records.length ? raw : null);
      if (this.records.length) this.options.storage.setItem(key, raw); else this.options.storage.removeItem(key);
    } catch { this.emit({ recoveryError: true, message: 'Recovery could not be stored in this tab. Download a copy before leaving.' }); }
  }
  private fail(message: string) {
    this.halted = true; this.persist(); this.detach(); clearTimeout(this.retry);
    this.presence.reset();
    this.emit({ status: 'rejected', message });
  }
  recoveryDownload(): string | null {
    // A removed member can export their own prior edits, after matching account
    // verification, without being granted fresh workspace/document access.
    if (!this.identityVerified || Date.now() >= this.expiresAt) return null;
    return JSON.stringify({ workspaceId: this.options.workspaceId, copies: this.records,
      current: this.pending.length ? { epoch: this.epoch, code: this.code.toString(), stdin: this.stdin.toString() } : undefined }, null, 2);
  }
  undo() { if (this.state.canEdit) this.undoManager.undo(); }
  redo() { if (this.state.canEdit) this.undoManager.redo(); }
  revoke() { if (!this.disposed) this.disconnected(4401); }
  destroy() {
    if (this.disposed) return;
    this.persist(); this.disposed = true; ++this.generation;
    this.controller?.abort(); clearTimeout(this.authTimer); clearTimeout(this.retry); clearInterval(this.timer);
    this.detach(); this.presence.destroy(); this.doc.off('update', this.changed); this.undoManager.destroy(); this.doc.destroy(); this.listeners.clear();
  }
}

export async function authorizeBrowserAccount(accountId: string, signal: AbortSignal) {
  const response = await fetch('/api/me', { credentials: 'include', cache: 'no-store', signal, headers: { 'x-workspace-account-id': accountId } });
  if (response.status === 401) return { userId: '', expiresAt: 0 };
  if (!response.ok) throw Error('Account verification unavailable');
  const account = await response.json();
  return { userId: account.user?.id as string, expiresAt: Date.parse(account.expiresAt) };
}

export async function authorizeBrowserWorkspace(accountId: string, workspaceId: string, signal: AbortSignal) {
  const identity = await authorizeBrowserAccount(accountId, signal);
  if (identity.userId !== accountId || !Number.isFinite(identity.expiresAt) || identity.expiresAt <= Date.now()) return identity;
  // Browsers hide HTTP upgrade rejection status. Preflight membership prevents
  // endlessly retrying a forbidden handshake as though it were a network outage.
  const response = await fetch('/api/collaborative-workspaces', { credentials: 'include', cache: 'no-store', signal, headers: { 'x-workspace-account-id': accountId } });
  if ([401, 403].includes(response.status)) return { userId: '', expiresAt: 0 };
  if (!response.ok) throw Error('Workspace access verification unavailable');
  const body = await response.json();
  if (!Array.isArray(body.workspaces)) throw Error('Invalid workspace discovery');
  return { ...identity, workspaceAllowed: body.workspaces.some((item: { id?: string; role?: unknown }) => item.id === workspaceId && isRole(item.role)) };
}
