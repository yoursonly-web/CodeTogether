import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { defaultDocumentLimits, DocumentError, synchronizeDocument, type DocumentLimits } from './documents.js';
import { readCollaborativeDocument, persistDocumentUpdate } from './persistence.js';
import { withWorkspacePermission, withCommittedWorkspaceRead, WorkspacePermissionError, type VerifiedWorkspaceSession, type WorkspaceRole } from './permissions.js';
import { documentProtocol, maxBufferedProposals, parseSyncPacket, snapshotPacket, syncRequest, updatePacket, uploadTimeoutMs, WorkspaceSyncQueue, type SyncRequest } from './sync-protocol.js';

export interface DocumentPeer {
  id: string; workspaceId: string; principal: VerifiedWorkspaceSession & { expiresAt: number };
  role: WorkspaceRole; ready: boolean; removed: boolean; protocol: string; documentReady?: boolean;
}
interface Transport {
  peers(id: string): DocumentPeer[];
  send(peer: DocumentPeer, data: object): void;
  bytes(peer: DocumentPeer, data: Uint8Array): Promise<void>;
  close(peer: DocumentPeer, code: number, reason: string): void;
  maxChunk: number;
  maxRooms?: number;
  messagesPerSecond?: number;
}
interface Upload extends SyncRequest { state: Buffer; offset: number; timer: NodeJS.Timeout }

export class DocumentSynchronization {
  private queue: WorkspaceSyncQueue;
  private uploads = new Map<string, Upload>();
  private buffered = 0;
  constructor(private pool: Pool, private transport: Transport, private limits: DocumentLimits = defaultDocumentLimits) {
    this.queue = new WorkspaceSyncQueue(transport.maxRooms ?? 50);
  }
  get bufferedBytes() { return this.buffered; }
  get queuedRooms() { return this.queue.size; }
  get pendingOperations() { return this.queue.pendingCount; }
  release(peer: DocumentPeer) {
    const upload = this.uploads.get(peer.id);
    if (upload) { clearTimeout(upload.timer); this.buffered -= upload.bytes; this.uploads.delete(peer.id); }
  }
  async drain() { await this.queue.drain(); }

  // These are already committed bytes. Hold fresh session/workspace locks while
  // enqueueing them, so removal/logout cannot commit halfway through delivery.
  // No candidate or new-write acknowledgement is ever published in its writer.
  private async deliver(peer: DocumentPeer, operation: () => Promise<void>) {
    if (peer.removed) return;
    try {
      await withCommittedWorkspaceRead(this.pool, peer.principal, peer.workspaceId, async access => {
        if (access.mode !== 'collaborative' || peer.removed) return;
        if (peer.role !== access.role && peer.ready) this.transport.send(peer, { type: 'role', role: access.role });
        peer.role = access.role;
        await operation();
      });
    } catch (error) {
      this.transport.close(peer, error instanceof WorkspacePermissionError ? (error.statusCode === 401 ? 4401 : 4403) : 1013, 'Document access unavailable');
    }
  }
  private async packet(peer: DocumentPeer, kind: 'snapshot' | 'diff' | 'update', epoch: string, sequence: string, data: Uint8Array, requestId: string) {
    if (peer.removed || Date.now() >= peer.principal.expiresAt) return;
    const timer = setTimeout(() => this.transport.close(peer, 4408, 'Document delivery timeout'), 2000); timer.unref();
    try {
      this.transport.send(peer, { type: 'document', kind, epoch, sequence, bytes: data.length, requestId });
      for (let offset = 0; offset < data.length; offset += this.transport.maxChunk) {
        if (peer.removed || Date.now() >= peer.principal.expiresAt) break;
        await this.transport.bytes(peer, data.subarray(offset, offset + this.transport.maxChunk));
      }
    } finally { clearTimeout(timer); }
  }
  async hello(peer: DocumentPeer) {
    try {
      await this.queue.run(peer.workspaceId, async () => {
        if (peer.removed) return;
        const snapshot = await readCollaborativeDocument(this.pool, peer.principal, peer.workspaceId, this.limits);
        await this.deliver(peer, async () => {
          this.transport.send(peer, { type: 'welcome', connectionId: peer.id, workspaceId: peer.workspaceId, userId: peer.principal.userId,
            role: peer.role, mutations: peer.role !== 'viewer', epoch: snapshot.epoch, sequence: snapshot.sequence, protocol: documentProtocol,
            limits: { maxChunkBytes: this.transport.maxChunk, maxUpdateBytes: this.limits.maxUpdateBytes,
              maxSnapshotBytes: this.limits.maxSnapshotBytes, messagesPerSecond: this.transport.messagesPerSecond ?? 20 } });
          await this.packet(peer, 'snapshot', snapshot.epoch, snapshot.sequence, snapshotPacket(snapshot.state), randomUUID());
        });
        if (!peer.removed) { peer.ready = true; peer.documentReady = true; }
      });
    } catch { this.transport.close(peer, 1013, 'Synchronization unavailable'); }
  }
  async begin(peer: DocumentPeer, input: Record<string, unknown>) {
    if (this.uploads.has(peer.id)) throw new DocumentError(400, 'UPLOAD_IN_PROGRESS');
    const request = syncRequest(input, this.limits);
    if (this.buffered + request.bytes > maxBufferedProposals) throw new DocumentError(503, 'SYNC_BUSY');
    // Charge the complete reservation, but grow actual memory with received
    // fragments. Repeated BEGIN/abort requests cannot churn 512 KiB buffers.
    const state = Buffer.alloc(0);
    const timer = setTimeout(() => { this.release(peer); this.transport.close(peer, 4408, 'Upload timeout'); }, uploadTimeoutMs); timer.unref();
    this.buffered += request.bytes;
    this.uploads.set(peer.id, { ...request, state, offset: 0, timer });
    this.transport.send(peer, { type: 'continue', requestId: request.requestId, offset: 0 });
  }
  async chunk(peer: DocumentPeer, bytes: Uint8Array) {
    const upload = this.uploads.get(peer.id);
    if (!upload || !bytes.length || upload.offset + bytes.length > upload.bytes) throw new DocumentError(400, 'INVALID_FRAGMENT');
    // Check every fragment under the existing read gate before retaining input.
    await withWorkspacePermission(this.pool, peer.principal, peer.workspaceId, 'read', async () => {
      if (peer.removed || !this.uploads.has(peer.id)) throw new WorkspacePermissionError(401);
      if (upload.offset + bytes.length > upload.state.length) {
        const next = Buffer.alloc(Math.min(upload.bytes, Math.max(4096, upload.state.length * 2, upload.offset + bytes.length)));
        upload.state.copy(next); upload.state = next;
      }
      upload.state.set(bytes, upload.offset); upload.offset += bytes.length;
    });
    if (peer.removed || !this.uploads.has(peer.id)) return;
    if (upload.offset !== upload.bytes) {
      this.transport.send(peer, { type: 'continue', requestId: upload.requestId, offset: upload.offset }); return;
    }
    clearTimeout(upload.timer); this.uploads.delete(peer.id);
    try {
      const packet = parseSyncPacket(upload.state, this.limits);
      await this.queue.run(peer.workspaceId, async () => {
        if (peer.removed) return;
        if (packet.kind === 'read') {
          const snapshot = await readCollaborativeDocument(this.pool, peer.principal, peer.workspaceId, this.limits);
          if (snapshot.epoch !== upload.epoch) throw new DocumentError(409, 'EPOCH_CONFLICT');
          const response = await synchronizeDocument(snapshot.state, packet.data, this.limits);
          await this.deliver(peer, () => this.packet(peer, 'diff', snapshot.epoch, snapshot.sequence, response.reply!, upload.requestId));
          return;
        }
        // The service checks current edit permission/session again under SQL
        // locks, validates a disposable worker candidate, then COMMITs first.
        const ack = await persistDocumentUpdate(this.pool, peer.principal, peer.workspaceId, upload.epoch, packet.data, this.limits);
        const committed = updatePacket(packet.data);
        for (const target of this.transport.peers(peer.workspaceId)) {
          if (target.protocol !== documentProtocol || !target.documentReady || target.removed) continue;
          await this.deliver(target, async () => {
            await this.packet(target, 'update', ack.epoch, ack.sequence, committed, upload.requestId);
            if (target.id === peer.id && !target.removed && Date.now() < target.principal.expiresAt)
              this.transport.send(target, { type: 'ack', requestId: upload.requestId, epoch: ack.epoch, sequence: ack.sequence, updateHash: ack.updateHash });
          });
        }
      });
    } catch (error) { this.failure(peer, error, upload.requestId); }
    finally { this.buffered -= upload.bytes; }
  }
  failure(peer: DocumentPeer, error: unknown, requestId?: string) {
    this.release(peer);
    if (error instanceof WorkspacePermissionError) {
      if (error.statusCode === 403 && !peer.removed) this.transport.send(peer, { type: 'reject', requestId, code: 'READ_ONLY' });
      else this.transport.close(peer, error.statusCode === 401 ? 4401 : 4403, 'Document access unavailable');
    } else if (error instanceof DocumentError && error.statusCode < 500) {
      this.transport.send(peer, { type: 'reject', requestId, code: error.code });
    } else if (error instanceof DocumentError && ['VALIDATION_BUSY', 'SYNC_BUSY'].includes(error.code)) {
      this.transport.send(peer, { type: 'reject', requestId, code: 'RETRY_LATER' });
    } else {
      // COMMIT may have succeeded before a connection error. Never guess or
      // issue a false rejection/ack: reconnect reconstructs PostgreSQL state.
      for (const target of this.transport.peers(peer.workspaceId)) if (target.protocol === documentProtocol)
        this.transport.close(target, 1013, 'Synchronization unavailable');
    }
  }
}
