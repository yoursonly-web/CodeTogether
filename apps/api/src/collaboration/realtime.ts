import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import { randomBytes, randomUUID } from 'node:crypto';
import { withWorkspacePermission, WorkspacePermissionError, type VerifiedWorkspaceSession, type WorkspaceRole } from './permissions.js';
import { validWorkspaceId } from '../workspaces.js';
import { DocumentSynchronization, type DocumentPeer } from './synchronization.js';
import { documentProtocol } from './sync-protocol.js';
import { defaultDocumentLimits, type DocumentLimits } from './documents.js';
import { WorkspacePresence } from './presence.js';

export const realtimeProtocol = 'codetogether-collab-v1';
export interface RealtimeLimits { heartbeatMs: number; heartbeatTimeoutMs: number; helloTimeoutMs: number; closeGraceMs: number; maxPayload: number; maxBufferedBytes: number; messagesPerSecond: number; maxConnections: number; maxRooms: number }
export const defaultRealtimeLimits: RealtimeLimits = { heartbeatMs: 15000, heartbeatTimeoutMs: 30000, helloTimeoutMs: 5000, closeGraceMs: 1000, maxPayload: 4096, maxBufferedBytes: 65536, messagesPerSecond: 20, maxConnections: 100, maxRooms: 50 };
export function readRealtimeLimits(env: NodeJS.ProcessEnv): RealtimeLimits {
  const result = { ...defaultRealtimeLimits };
  for (const [key, name, min, max] of [
    ['heartbeatMs', 'WS_HEARTBEAT_MS', 1000, 30000], ['heartbeatTimeoutMs', 'WS_HEARTBEAT_TIMEOUT_MS', 2000, 60000],
    ['helloTimeoutMs', 'WS_HELLO_TIMEOUT_MS', 1000, 10000], ['maxPayload', 'WS_MAX_PAYLOAD_BYTES', 256, 4096],
    ['maxBufferedBytes', 'WS_MAX_BUFFERED_BYTES', 4096, 262144], ['messagesPerSecond', 'WS_MESSAGES_PER_SECOND', 1, 60],
    ['maxConnections', 'WS_MAX_CONNECTIONS', 5, 500], ['maxRooms', 'WS_MAX_ROOMS', 1, 100],
  ] as const) {
    const value = env[name] === undefined ? result[key] : Number(env[name]);
    if (!Number.isInteger(value) || value < min || value > max) throw Error('Invalid WebSocket resource configuration.');
    result[key] = value;
  }
  if (result.heartbeatTimeoutMs < result.heartbeatMs) throw Error('WebSocket heartbeat timeout must cover its interval.');
  return result;
}
interface Principal extends VerifiedWorkspaceSession { expiresAt: number }
interface Entry extends DocumentPeer {
  id: string; workspaceId: string; principal: Principal; role: WorkspaceRole;
  socket?: WebSocket; ready: boolean; busy: boolean; removed: boolean;
  timer?: NodeJS.Timeout; expiryTimer?: NodeJS.Timeout; closingTimer?: NodeJS.Timeout;
  tokens: number; tokenTime: number; challenge?: Buffer; pingAt: number;
}
function unavailable(statusCode: number): never { throw Object.assign(Error('Realtime connection unavailable.'), { statusCode }); }

export class RealtimeRegistry {
  private rooms = new Map<string, Set<Entry>>();
  private closing = false;
  private ticking = false;
  private timer: NodeJS.Timeout;
  private pendingAuth = 0;
  readonly documents: DocumentSynchronization;
  readonly presence: WorkspacePresence;
  constructor(private app: FastifyInstance, private pool: Pool, readonly limits = defaultRealtimeLimits, documentLimits = defaultDocumentLimits) {
    this.presence = new WorkspacePresence(pool, {
      send: (peer, data) => this.sendPresence(peer as Entry, data),
      control: (peer, data) => this.send(peer as Entry, data),
      close: (peer, code, reason) => this.close(peer as Entry, code, reason),
    });
    this.documents = new DocumentSynchronization(pool, {
      peers: id => [...(this.rooms.get(id) ?? [])],
      send: (peer, data) => this.send(peer as Entry, data),
      close: (peer, code, reason) => this.close(peer as Entry, code, reason),
      bytes: (peer, data) => this.sendBytes(peer as Entry, data), maxChunk: limits.maxPayload, maxRooms: limits.maxRooms, messagesPerSecond: limits.messagesPerSecond,
    }, documentLimits);
    this.timer = setInterval(() => { void this.tick(); }, limits.heartbeatMs); this.timer.unref();
  }
  get connectionCount() { return [...this.rooms.values()].reduce((sum, room) => sum + room.size, 0); }
  get roomCount() { return this.rooms.size; }
  private entries() { return [...this.rooms.values()].flatMap(room => [...room]); }
  async reserve(workspaceId: string, authenticate: () => Promise<Principal | null>, protocol = realtimeProtocol): Promise<Entry> {
    if (this.closing || this.pendingAuth >= 32) unavailable(503);
    this.pendingAuth++;
    let entry: Entry | undefined;
    try {
      let principal: Principal | null;
      try { principal = await authenticate(); } catch { unavailable(503); }
      if (!principal) throw new WorkspacePermissionError(401);
      await withWorkspacePermission(this.pool, principal, workspaceId, 'read', async (client, access) => {
        if (access.mode !== 'collaborative') throw new WorkspacePermissionError(404);
        const row = (await client.query('SELECT participant_connection_limit FROM workspaces WHERE id = $1', [workspaceId])).rows[0];
        const room = this.rooms.get(workspaceId) ?? new Set<Entry>();
        // No await between counting and reserving: concurrent admissions cannot
        // exceed the workspace cap, including sockets not yet upgraded/HELLOed.
        if (this.closing || room.size >= row.participant_connection_limit) unavailable(409);
        if (this.connectionCount >= this.limits.maxConnections || (!room.size && this.rooms.size >= this.limits.maxRooms)) unavailable(503);
        if (this.entries().filter(item => item.principal.userId === principal.userId).length >= 20) unavailable(429);
        entry = { id: randomUUID(), workspaceId, principal, role: access.role, protocol, ready: false, busy: false, removed: false,
          tokens: this.limits.messagesPerSecond, tokenTime: Date.now(), pingAt: 0 };
        room.add(entry); this.rooms.set(workspaceId, room);
        entry.timer = setTimeout(() => this.close(entry!, 4408, 'Handshake timeout'), this.limits.helloTimeoutMs); entry.timer.unref();
      });
      if (!entry || entry.removed) unavailable(503);
      return entry;
    } catch (error) { if (entry) this.close(entry, 1013, 'Service unavailable'); throw error; }
    finally { this.pendingAuth--; }
  }
  private release(entry: Entry) {
    if (!this.rooms.get(entry.workspaceId)?.has(entry)) return;
    entry.removed = true; clearTimeout(entry.timer); clearTimeout(entry.expiryTimer); clearTimeout(entry.closingTimer);
    this.documents.release(entry);
    this.presence.leave(entry);
    const room = this.rooms.get(entry.workspaceId); room?.delete(entry);
    if (!room?.size) this.rooms.delete(entry.workspaceId);
    this.app.log.info({ event: 'realtime_closed', connectionId: entry.id }, 'Realtime connection closed');
  }
  close(entry: Entry, code: number, reason: string) {
    if (entry.removed) return;
    entry.removed = true; clearTimeout(entry.timer); clearTimeout(entry.expiryTimer);
    this.documents.release(entry);
    this.presence.leave(entry);
    if (entry.socket && entry.socket.readyState !== WebSocket.CLOSED) {
      entry.socket.close(code, reason);
      entry.closingTimer = setTimeout(() => entry.socket?.terminate(), this.limits.closeGraceMs); entry.closingTimer.unref();
    } else this.release(entry);
  }
  private consume(entry: Entry) {
    const now = Date.now();
    entry.tokens = Math.min(this.limits.messagesPerSecond, entry.tokens + (now - entry.tokenTime) * this.limits.messagesPerSecond / 1000);
    entry.tokenTime = now;
    if (entry.tokens < 1) { this.close(entry, 4429, 'Rate limit'); return false; }
    entry.tokens--; return true;
  }
  private send(entry: Entry, data: object) {
    const socket = entry.socket;
    if (entry.removed || socket?.readyState !== WebSocket.OPEN) return;
    const encoded = JSON.stringify(data);
    if (socket.bufferedAmount + Buffer.byteLength(encoded) > this.limits.maxBufferedBytes) return this.close(entry, 4408, 'Slow consumer');
    socket.send(encoded, error => { if (error) this.close(entry, 1013, 'Transport failure'); });
  }
  private async sendBytes(entry: Entry, data: Uint8Array): Promise<void> {
    const socket = entry.socket;
    if (entry.removed || socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount + data.length > this.limits.maxBufferedBytes) { this.close(entry, 4408, 'Slow consumer'); return; }
    await new Promise<void>((resolve, reject) => {
      const closed = () => { cleanup(); reject(Error('Transport closed')); };
      const timer = setTimeout(() => { this.close(entry, 4408, 'Document delivery timeout'); closed(); }, 2000); timer.unref();
      const cleanup = () => { clearTimeout(timer); socket.off('close', closed); };
      socket.once('close', closed);
      socket.send(data, { binary: true }, error => { cleanup(); if (error) reject(Error('Transport unavailable')); else resolve(); });
    });
  }
  private async sendPresence(entry: Entry, data: object): Promise<void> {
    const socket = entry.socket, encoded = JSON.stringify(data);
    if (entry.removed || socket?.readyState !== WebSocket.OPEN || Date.now() >= entry.principal.expiresAt) return;
    if (socket.bufferedAmount + Buffer.byteLength(encoded) > this.limits.maxBufferedBytes) { this.close(entry, 4408, 'Slow consumer'); return; }
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); socket.off('close', closed); };
      const closed = () => { cleanup(); reject(Error('Presence transport closed')); };
      const timer = setTimeout(() => { this.close(entry, 4408, 'Presence delivery timeout'); closed(); }, 2000); timer.unref();
      socket.once('close', closed);
      socket.send(encoded, { binary: false }, error => { cleanup(); if (error) reject(Error('Presence unavailable')); else resolve(); });
    });
  }
  private async check(entry: Entry): Promise<boolean> {
    if (entry.removed) return false;
    try {
      const current = await withWorkspacePermission(this.pool, entry.principal, entry.workspaceId, 'read', async (client, access) => {
        if (access.mode !== 'collaborative') throw new WorkspacePermissionError(404);
        return { role: access.role, cap: (await client.query('SELECT participant_connection_limit FROM workspaces WHERE id = $1', [entry.workspaceId])).rows[0].participant_connection_limit };
      });
      if (entry.removed) return false;
      const position = [...(this.rooms.get(entry.workspaceId) ?? [])].indexOf(entry);
      if (position >= current.cap) { this.close(entry, 4409, 'Room limit changed'); return false; }
      if (entry.role !== current.role) {
        entry.role = current.role;
        if (entry.ready) this.send(entry, { type: 'role', role: current.role });
        this.presence.changed(entry);
      }
      return true;
    } catch (error) {
      this.close(entry, error instanceof WorkspacePermissionError ? (error.statusCode === 401 ? 4401 : 4403) : 1013, 'Access unavailable');
      return false;
    }
  }
  attach(entry: Entry, socket: WebSocket) {
    if (entry.removed) { socket.close(1013, 'Admission expired'); return; }
    entry.socket = socket;
    socket.on('close', () => { clearTimeout(entry.closingTimer); this.release(entry); });
    socket.on('error', () => this.close(entry, 1013, 'Transport failure'));
    socket.on('pong', data => {
      if (!this.consume(entry)) return;
      if (entry.challenge?.equals(data)) entry.challenge = undefined;
    });
    socket.on('ping', () => { this.consume(entry); });
    socket.on('message', (data, binary) => {
      if (entry.removed || !this.consume(entry)) return;
      if (binary && entry.protocol !== documentProtocol) return this.close(entry, 1003, 'Binary messages disabled');
      if (entry.busy) return this.close(entry, 1008, 'Wait for response');
      entry.busy = true;
      const operation = binary
        ? (entry.ready ? this.documents.chunk(entry, data as Buffer) : Promise.resolve(this.close(entry, 1008, 'Handshake required')))
        : this.message(entry, data.toString());
      void operation.catch(error => {
        if (entry.protocol === documentProtocol) this.documents.failure(entry, error);
        else this.close(entry, 1013, 'Service unavailable');
      }).finally(() => {
        entry.busy = false;
        // The flow-control barrier is after read-delivery locks have released.
        // A v2 client waits for idle, not merely ack/document, before sending.
        if (entry.protocol === documentProtocol && !entry.removed) this.send(entry, { type: 'idle' });
      });
    });
    entry.expiryTimer = setTimeout(() => this.close(entry, 4401, 'Session expired'), Math.max(1, entry.principal.expiresAt - Date.now())); entry.expiryTimer.unref();
    this.app.log.info({ event: 'realtime_opened', connectionId: entry.id }, 'Realtime transport opened');
  }
  private async message(entry: Entry, raw: string) {
    let input: Record<string, unknown>;
    try { input = JSON.parse(raw); } catch { return this.close(entry, 1008, 'Invalid message'); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return this.close(entry, 1008, 'Invalid message');
    if (!entry.ready) {
      const keys = Object.keys(input).sort().join(',');
      if ((keys !== 'accountId,type' && !(entry.protocol === documentProtocol && keys === 'accountId,presence,type' && input.presence === 1))
        || input.type !== 'hello' || input.accountId !== entry.principal.userId) return this.close(entry, 1008, 'Invalid account handshake');
      if (!await this.check(entry)) return;
      if (entry.protocol === documentProtocol) {
        clearTimeout(entry.timer); await this.documents.hello(entry);
        if (input.presence === 1 && !entry.removed) this.presence.join(entry);
        return;
      }
      clearTimeout(entry.timer); entry.ready = true;
      this.send(entry, { type: 'welcome', connectionId: entry.id, workspaceId: entry.workspaceId, userId: entry.principal.userId, role: entry.role, mutations: false });
      return;
    }
    if (entry.protocol === documentProtocol && input.type === 'awareness') { await this.presence.update(entry, input); return; }
    if (entry.protocol === documentProtocol && input.type === 'sync') {
      if (await this.check(entry)) await this.documents.begin(entry, input);
      return;
    }
    if (input.type !== 'ping' || Object.keys(input).some(key => key !== 'type' && key !== 'nonce')
      || (input.nonce !== undefined && (typeof input.nonce !== 'string' || !/^[A-Za-z0-9_-]{0,32}$/.test(input.nonce)))) return this.close(entry, 1008, 'Message type disabled');
    if (await this.check(entry)) this.send(entry, { type: 'pong', ...(input.nonce === undefined ? {} : { nonce: input.nonce }) });
  }
  async revalidateWorkspace(id: string) { await Promise.all(this.entries().filter(entry => entry.workspaceId === id).map(entry => this.check(entry))); }
  closeSession(id: string) { for (const entry of this.entries()) if (entry.principal.sessionId === id) this.close(entry, 4401, 'Session ended'); }
  async tick() {
    if (this.ticking || this.closing) return;
    this.ticking = true;
    try {
      await Promise.all(this.entries().map(async entry => {
        if (entry.challenge && Date.now() - entry.pingAt >= this.limits.heartbeatTimeoutMs) return this.close(entry, 4408, 'Heartbeat timeout');
        if (!await this.check(entry) || !entry.ready) return;
        this.presence.changed(entry);
        if (entry.socket!.bufferedAmount > this.limits.maxBufferedBytes) return this.close(entry, 4408, 'Slow consumer');
        if (!entry.challenge) { entry.challenge = randomBytes(8); entry.pingAt = Date.now(); entry.socket!.ping(entry.challenge, undefined, error => { if (error) this.close(entry, 1013, 'Transport failure'); }); }
      }));
    } catch { for (const entry of this.entries()) this.close(entry, 1013, 'Service unavailable'); }
    finally { this.ticking = false; }
  }
  async shutdown() {
    this.closing = true; clearInterval(this.timer);
    const sockets = this.entries().flatMap(entry => entry.socket ? [entry.socket] : []);
    for (const entry of this.entries()) this.close(entry, 1001, 'Server shutdown');
    await Promise.race([Promise.all(sockets.map(socket => socket.readyState === WebSocket.CLOSED ? Promise.resolve() : new Promise<void>(resolve => socket.once('close', () => resolve())))), new Promise(resolve => setTimeout(resolve, this.limits.closeGraceMs))]);
    for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    await this.documents.drain();
    await this.presence.shutdown();
  }
}
declare module 'fastify' { interface FastifyRequest { realtimeEntry: Entry | null } }

export async function registerRealtime(app: FastifyInstance, pool: Pool, origin: string,
  authenticate: (request: FastifyRequest) => Promise<Principal | null>, limits = defaultRealtimeLimits, documentLimits: DocumentLimits = defaultDocumentLimits) {
  const registry = new RealtimeRegistry(app, pool, limits, documentLimits);
  app.addHook('preClose', async () => { await registry.shutdown(); });
  await app.register(websocket, { options: { maxPayload: limits.maxPayload, perMessageDeflate: false },
    errorHandler: (error: Error & { code?: string }, socket) => {
      socket.close(error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' ? 1009 : 1008, 'Invalid transport frame');
    } });
  await app.register(async routes => {
    routes.decorateRequest('realtimeEntry', null);
    routes.get<{ Params: { id: string } }>('/api/workspaces/:id/realtime', {
      websocket: true, config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      preValidation: async request => {
        if (!request.ws) unavailable(426);
        if (request.headers.origin !== origin) unavailable(403);
        if (!validWorkspaceId(request.params.id) || request.url.includes('?')) unavailable(400);
        const protocol = request.headers['sec-websocket-protocol'];
        if (protocol !== realtimeProtocol && protocol !== documentProtocol) unavailable(400);
        request.realtimeEntry = await registry.reserve(request.params.id, () => authenticate(request), protocol);
        const entry = request.realtimeEntry;
        request.raw.socket?.once('close', () => registry.close(entry, 1001, 'Connection ended'));
      },
    }, (socket, request) => registry.attach(request.realtimeEntry!, socket));
  });
  return registry;
}
