import type { Pool } from 'pg';
import { createHash } from 'node:crypto';
import { withWorkspacePermission, WorkspacePermissionError, type VerifiedWorkspaceSession } from './permissions.js';
import { defaultDocumentLimits, DocumentError, initializeDocument, reconstructDocument, validateDocumentUpdate, type DocumentLimits } from './documents.js';

export async function convertWorkspace(pool: Pool, principal: VerifiedWorkspaceSession | null, id: string, expectedVersion: number, limits: DocumentLimits = defaultDocumentLimits) {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1 || expectedVersion >= 2147483647) throw new DocumentError(400, 'INVALID_VERSION');
  return withWorkspacePermission(pool, principal, id, 'read', async (client, access) => {
    if (access.role !== 'owner') throw new WorkspacePermissionError(403);
    if (access.mode !== 'personal') throw new DocumentError(409, 'ALREADY_COLLABORATIVE');
    const current = (await client.query('SELECT code, stdin, version FROM workspaces WHERE id = $1', [id])).rows[0];
    if (current.version !== expectedVersion) throw new DocumentError(409, 'VERSION_CONFLICT');
    const snapshot = await initializeDocument(current.code, current.stdin, limits);
    await client.query('SET LOCAL synchronous_commit = on');
    // Guard against configurations that cannot uphold a durable ack contract.
    if ((await client.query('SHOW fsync')).rows[0].fsync !== 'on') throw new DocumentError(503, 'DURABILITY_UNAVAILABLE');
    await client.query("UPDATE workspaces SET mode = 'collaborative', version = version + 1, authorization_version = authorization_version + 1 WHERE id = $1 AND version = $2 AND mode = 'personal'", [id, expectedVersion]);
    const document = (await client.query('INSERT INTO workspace_documents (workspace_id, state) VALUES ($1, $2) RETURNING epoch, committed_seq::text AS sequence', [id, Buffer.from(snapshot.state)])).rows[0];
    return { workspaceId: id, mode: 'collaborative', version: expectedVersion + 1, ...document };
  });
}

export async function readCollaborativeDocument(pool: Pool, principal: VerifiedWorkspaceSession | null, id: string, limits: DocumentLimits = defaultDocumentLimits) {
  return withWorkspacePermission(pool, principal, id, 'read', async (client, access) => {
    if (access.mode !== 'collaborative') throw new DocumentError(409, 'NOT_COLLABORATIVE');
    const row = (await client.query('SELECT d.state, d.state_hash, d.epoch, d.committed_seq::text AS sequence, w.code, w.stdin FROM workspace_documents d JOIN workspaces w ON w.id = d.workspace_id WHERE d.workspace_id = $1', [id])).rows[0];
    const snapshot = await reconstructDocument(row.state, limits);
    if (!createHash('sha256').update(row.state).digest().equals(row.state_hash) || snapshot.code !== row.code || snapshot.stdin !== row.stdin) throw new DocumentError(503, 'DOCUMENT_INTEGRITY');
    return { ...snapshot, epoch: row.epoch as string, sequence: row.sequence as string };
  });
}

// Internal service only. Acknowledgement is the resolved result, after the
// transaction helper has successfully COMMITted; never publish in the callback.
export async function persistDocumentUpdate(pool: Pool, principal: VerifiedWorkspaceSession | null, id: string, epoch: string, update: Uint8Array, limits: DocumentLimits = defaultDocumentLimits,
  validation = { reconstructDocument, validateDocumentUpdate }) {
  return withWorkspacePermission(pool, principal, id, 'editContent', async (client, access) => {
    if (access.mode !== 'collaborative') throw new DocumentError(409, 'NOT_COLLABORATIVE');
    const row = (await client.query('SELECT d.state, d.epoch, d.committed_seq::text AS sequence, w.code, w.stdin FROM workspace_documents d JOIN workspaces w ON w.id = d.workspace_id WHERE d.workspace_id = $1', [id])).rows[0];
    if (row.epoch !== epoch) throw new DocumentError(409, 'EPOCH_CONFLICT');
    const base = await validation.reconstructDocument(row.state, limits);
    if (base.code !== row.code || base.stdin !== row.stdin) throw new DocumentError(503, 'DOCUMENT_INTEGRITY');
    const candidate = await validation.validateDocumentUpdate(row.state, update, limits);
    await client.query('SET LOCAL synchronous_commit = on');
    if ((await client.query('SHOW fsync')).rows[0].fsync !== 'on') throw new DocumentError(503, 'DURABILITY_UNAVAILABLE');
    const result = await client.query('SELECT persist_workspace_document($1, $2, $3, $4, $5, $6)::text AS sequence', [id, epoch, row.sequence, Buffer.from(candidate.state), candidate.code, candidate.stdin]);
    return { workspaceId: id, epoch, sequence: result.rows[0].sequence as string,
      updateHash: createHash('sha256').update(update).digest('hex'), state: candidate.state };
  });
}
