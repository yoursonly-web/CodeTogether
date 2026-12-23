import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import type { Pool } from 'pg';
import { withCommittedWorkspaceRead, withWorkspacePermission, WorkspacePermissionError } from './permissions.js';
import type { DocumentPeer } from './synchronization.js';
import { clientPresence, displayName, encodePresence, maxPresenceClock, participantColor } from './presence-protocol.js';
import type { PresenceCursor } from './presence-protocol.js';

interface Participant { peer: DocumentPeer; clientId: number; cursor: PresenceCursor | null; inputClock: number; tokens: number; tokenTime: number; known: Map<number, number>; roster: string }
interface Room { doc: Y.Doc; awareness: Awareness; members: Map<string, Participant>; dirty: boolean; disposed: boolean; timer?: NodeJS.Timeout; running?: Promise<void> }
interface PresenceTransport { send(peer: DocumentPeer, data: object): Promise<void>; control(peer: DocumentPeer, data: object): void; close(peer: DocumentPeer, code: number, reason: string): void }

// No authoritative document, recovery state, cursor history or database writes.
export class WorkspacePresence {
  private rooms = new Map<string, Room>();
  private nextId = 1;
  private closed = false;
  private pending = new Set<Promise<void>>();
  private heartbeat: NodeJS.Timeout;
  constructor(private pool: Pool, private transport: PresenceTransport) {
    this.heartbeat = setInterval(() => { for (const room of this.rooms.values()) this.schedule(room); }, 10000);
    this.heartbeat.unref();
  }
  get roomCount() { return this.rooms.size; }
  get participantCount() { return [...this.rooms.values()].reduce((sum, room) => sum + room.members.size, 0); }
  get metadataCount() { return [...this.rooms.values()].reduce((sum, room) => sum + room.awareness.meta.size, 0); }
  get pendingBroadcasts() { return this.pending.size; }
  join(peer: DocumentPeer) {
    if (this.closed || peer.removed || !peer.documentReady || this.nextId >= 0xffffffff) return;
    let room = this.rooms.get(peer.workspaceId);
    if (!room) {
      const doc = new Y.Doc(); doc.clientID = 0;
      const awareness = new Awareness(doc); awareness.setLocalState(null);
      room = { doc, awareness, members: new Map(), dirty: false, disposed: false }; this.rooms.set(peer.workspaceId, room);
    }
    if (room.members.has(peer.id)) return;
    const participant: Participant = { peer, clientId: this.nextId++, cursor: null, inputClock: -1, tokens: 5, tokenTime: Date.now(), known: new Map(), roster: '' };
    room.members.set(peer.id, participant);
    this.transport.control(peer, { type: 'presence-ready', version: 1, clientId: participant.clientId });
    this.schedule(room);
  }
  changed(peer: DocumentPeer) { const room = this.rooms.get(peer.workspaceId); if (room?.members.has(peer.id)) this.schedule(room); }
  leave(peer: DocumentPeer) {
    const room = this.rooms.get(peer.workspaceId), participant = room?.members.get(peer.id);
    if (!room || !participant) return;
    room.members.delete(peer.id); room.awareness.states.delete(participant.clientId); room.awareness.meta.delete(participant.clientId);
    if (!room.members.size) { this.dispose(room); this.rooms.delete(peer.workspaceId); } else this.schedule(room);
  }
  async update(peer: DocumentPeer, input: Record<string, unknown>) {
    const room = this.rooms.get(peer.workspaceId), participant = room?.members.get(peer.id);
    if (!room || !participant || peer.removed) { this.transport.close(peer, 1008, 'Presence not enabled'); return; }
    const now = Date.now(); participant.tokens = Math.min(5, participant.tokens + (now - participant.tokenTime) * 5 / 1000); participant.tokenTime = now;
    if (participant.tokens < 1) { this.transport.close(peer, 4429, 'Awareness rate limit'); return; }
    participant.tokens--;
    let record: ReturnType<typeof clientPresence>;
    try { record = clientPresence(input, participant.clientId); }
    catch { this.transport.close(peer, 1008, 'Invalid awareness'); return; }
    try {
      await withWorkspacePermission(this.pool, peer.principal, peer.workspaceId, 'read', async () => {
        if (peer.removed || room.disposed || !room.members.has(peer.id)) return;
        if (record.clock <= participant.inputClock) return; // idempotent stale replay
        participant.inputClock = record.clock; participant.cursor = record.state.cursor; this.schedule(room);
      });
    } catch (error) {
      this.transport.close(peer, error instanceof WorkspacePermissionError ? (error.statusCode === 401 ? 4401 : 4403) : 1013, 'Awareness access unavailable');
    }
  }
  private schedule(room: Room) {
    if (this.closed || room.disposed) return;
    room.dirty = true;
    if (room.timer || room.running) return;
    room.timer = setTimeout(() => {
      room.timer = undefined; room.dirty = false;
      if (this.pending.size >= 4) { this.schedule(room); return; }
      const running = this.flush(room).catch(() => {
        for (const member of room.members.values()) this.transport.close(member.peer, 1013, 'Presence unavailable');
      }).finally(() => { this.pending.delete(running); room.running = undefined; if (room.dirty) this.schedule(room); });
      room.running = running; this.pending.add(running);
    }, 250); room.timer.unref();
  }
  private async flush(room: Room) {
    for (const target of room.members.values()) {
      if (room.disposed || this.closed) return;
      const peer = target.peer;
      if (peer.removed) continue;
      const deadline = setTimeout(() => this.transport.close(peer, 4408, 'Presence delivery deadline'), 2000); deadline.unref();
      try {
        await withCommittedWorkspaceRead(this.pool, peer.principal, peer.workspaceId, async (access, client) => {
          if (peer.removed || room.disposed || this.closed) return;
          if (peer.role !== access.role) { peer.role = access.role; this.transport.control(peer, { type: 'role', role: access.role }); }
          const members = [...room.members.values()].filter(member => !member.peer.removed);
          // Fresh names, roles and live sessions under the same workspace gate.
          // Only selected display names, never emails or session tokens, leave SQL.
          const rows = (await client.query<{ session_id: string; user_id: string; name: string; role: string }>(`SELECT s.id AS session_id, u.id AS user_id, left(u.name,256) AS name,
            CASE WHEN w.owner_id=u.id THEN 'owner' ELSE m.role END AS role
            FROM "session" s JOIN "user" u ON u.id=s."userId" JOIN workspaces w ON w.id=$1
            LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=u.id
            WHERE s.id=ANY($2::uuid[]) AND s."expiresAt">clock_timestamp()
              AND (w.owner_id=u.id OR m.user_id IS NOT NULL) FOR SHARE OF s`, [peer.workspaceId, members.map(member => member.peer.principal.sessionId)])).rows;
          const active = members.filter(member => rows.some(row => row.session_id === member.peer.principal.sessionId && row.user_id === member.peer.principal.userId));
          if (!active.includes(target)) { this.transport.close(peer, 4401, 'Presence session expired'); return; }
          const ids = active.map(member => member.clientId), roster = ids.join(',');
          if (target.roster !== roster) {
            await this.transport.send(peer, { type: 'presence-members', clients: ids }); target.roster = roster;
            for (const id of target.known.keys()) if (!ids.includes(id)) target.known.delete(id);
          }
          for (const member of active) {
            if (peer.removed || member.peer.removed || room.disposed) continue;
            const row = rows.find(row => row.session_id === member.peer.principal.sessionId && row.user_id === member.peer.principal.userId)!;
            const state = { user: { id: row.user_id, connectionId: member.peer.id, name: displayName(row.name), role: row.role, color: participantColor(row.user_id) }, cursor: member.cursor };
            const meta = room.awareness.meta.get(member.clientId), previous = room.awareness.getStates().get(member.clientId);
            if (!meta || JSON.stringify(previous) !== JSON.stringify(state) || Date.now() - meta.lastUpdated > 10000) {
              const clock = Math.max((meta?.clock ?? 0) + 1, member.inputClock + 1);
              if (clock >= maxPresenceClock) { this.transport.close(member.peer, 1008, 'Presence clock exhausted'); continue; }
              applyAwarenessUpdate(room.awareness, encodePresence([{ clientId: member.clientId, clock, state }]), 'server');
            }
            const clock = room.awareness.meta.get(member.clientId)!.clock;
            if (target.known.get(member.clientId) !== clock) {
              const bytes = encodeAwarenessUpdate(room.awareness, [member.clientId]);
              await this.transport.send(peer, { type: 'awareness', data: Buffer.from(bytes).toString('base64') }); target.known.set(member.clientId, clock);
            }
          }
        });
      } catch (error) { this.transport.close(peer, error instanceof WorkspacePermissionError ? (error.statusCode === 401 ? 4401 : 4403) : 1013, 'Presence access unavailable'); }
      finally { clearTimeout(deadline); }
    }
  }
  private dispose(room: Room) { room.disposed = true; clearTimeout(room.timer); room.doc.destroy(); }
  async shutdown() {
    this.closed = true; clearInterval(this.heartbeat);
    const rooms = [...this.rooms.values()]; rooms.forEach(room => this.dispose(room));
    await Promise.all([...this.pending]); this.rooms.clear();
  }
}
