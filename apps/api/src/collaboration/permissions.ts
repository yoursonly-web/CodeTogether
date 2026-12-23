import type { Pool, PoolClient } from 'pg';

export type WorkspaceRole = 'owner' | 'editor' | 'viewer';
export type WorkspaceMode = 'personal' | 'collaborative';
export type WorkspacePermission = 'read' | 'editContent' | 'editMetadata' | 'deleteWorkspace'
  | 'manageMembers' | 'manageInvitations' | 'convertWorkspace';
export interface WorkspaceAccess {
  id: string;
  mode: WorkspaceMode;
  role: WorkspaceRole;
  authorizationVersion: string;
}

export function canWorkspace(access: Pick<WorkspaceAccess, 'mode' | 'role'> | null, permission: WorkspacePermission): boolean {
  if (!access || !['personal', 'collaborative'].includes(access.mode)) return false;
  const { mode, role } = access;
  if (role === 'owner') {
    switch (permission) {
      case 'read': case 'editContent': case 'editMetadata': case 'deleteWorkspace': return true;
      case 'manageMembers': case 'manageInvitations': return mode === 'collaborative';
      case 'convertWorkspace': return mode === 'personal';
      default: return false;
    }
  }
  return mode === 'collaborative' && (role === 'editor' || role === 'viewer')
    && (permission === 'read' || (permission === 'editContent' && role === 'editor'));
}

export class WorkspacePermissionError extends Error {
  constructor(public readonly statusCode: 401 | 403 | 404) {
    super(statusCode === 401 ? 'Authentication required.' : statusCode === 404 ? 'Workspace not found.' : 'Workspace permission denied.');
  }
}

// userId MUST come from verified Better Auth identity, never a request body/header.
// Read checks are point-in-time; mutations must use withWorkspacePermission below.
export async function getWorkspaceAccess(db: Pool | PoolClient, id: string, userId: string | null): Promise<WorkspaceAccess | null> {
  if (!userId) return null;
  const result = await db.query<WorkspaceAccess>(`
    SELECT w.id, w.mode, CASE WHEN w.owner_id = $2 THEN 'owner' ELSE m.role END AS role,
           w.authorization_version::text AS "authorizationVersion"
    FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = $2
    WHERE w.id = $1 AND (w.owner_id = $2 OR (w.mode = 'collaborative' AND m.user_id IS NOT NULL))`, [id, userId]);
  return result.rows[0] ?? null;
}

export async function requireWorkspacePermission(db: Pool | PoolClient, id: string, userId: string | null, permission: WorkspacePermission): Promise<WorkspaceAccess> {
  if (!userId) throw new WorkspacePermissionError(401);
  const access = await getWorkspaceAccess(db, id, userId);
  if (!access) throw new WorkspacePermissionError(404);
  if (!canWorkspace(access, permission)) throw new WorkspacePermissionError(403);
  return access;
}

export interface VerifiedWorkspaceSession { userId: string; sessionId: string }

// Outbound delivery gate: document bytes must already be COMMITted; ephemeral
// presence may use the same read locks without writing any document. Keep revocation
// and logout behind the same locks until bounded socket enqueueing completes.
// Callers must enforce delivery deadlines and check expiry before each frame.
export async function withCommittedWorkspaceRead<T>(pool: Pool, principal: VerifiedWorkspaceSession, id: string,
  delivery: (access: WorkspaceAccess, client: PoolClient) => Promise<T>): Promise<T> {
  return withVerifiedWorkspaceSession(pool, principal, async client => {
    await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [id]);
    const access = await requireWorkspacePermission(client, id, principal.userId, 'read');
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '3000ms'");
    return delivery(access, client);
  });
}

// The principal must originate from Better Auth's verified getSession result.
// Session -> workspace lock order coordinates logout and membership revocation.
// The callback must use this client, perform bounded DB work only, and never
// publish/acknowledge externally: this promise resolves only AFTER COMMIT.
export async function withWorkspacePermission<T>(
  pool: Pool, principal: VerifiedWorkspaceSession | null, id: string, permission: WorkspacePermission,
  operation: (client: PoolClient, access: WorkspaceAccess) => Promise<T>,
): Promise<T> {
  return withVerifiedWorkspaceSession(pool, principal, async client => {
    await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [id]);
    const access = await requireWorkspacePermission(client, id, principal!.userId, permission);
    return operation(client, access);
  });
}

// Joining is session-authenticated but cannot require preexisting membership.
export async function withVerifiedWorkspaceSession<T>(
  pool: Pool, principal: VerifiedWorkspaceSession | null, operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!principal) throw new WorkspacePermissionError(401);
  const client = await pool.connect();
  let failedRollback = false;
  try {
    await client.query('BEGIN');
    const session = await client.query(`SELECT id FROM "session" WHERE id = $1 AND "userId" = $2
      AND "expiresAt" > clock_timestamp() FOR SHARE`, [principal.sessionId, principal.userId]);
    if (!session.rows.length) throw new WorkspacePermissionError(401);
    const result = await operation(client);
    const valid = await client.query('SELECT id FROM "session" WHERE id = $1 AND "expiresAt" > clock_timestamp()', [principal.sessionId]);
    if (!valid.rows.length) throw new WorkspacePermissionError(401);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { failedRollback = true; }
    throw error;
  } finally { client.release(failedRollback); }
}
