import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { validWorkspaceId } from '../workspaces.js';
import { convertWorkspace } from './persistence.js';
import { defaultDocumentLimits, type DocumentLimits } from './documents.js';
import { createInvitationToken, hashInvitationToken, DEFAULT_INVITATION_TTL_SECONDS } from './invitation-tokens.js';
import { withVerifiedWorkspaceSession, withWorkspacePermission, WorkspacePermissionError, type VerifiedWorkspaceSession, type WorkspacePermission } from './permissions.js';

function fail(statusCode: number, message: string): never { throw Object.assign(new Error(message), { statusCode }); }
export function sharingFields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) fail(400, 'Invalid fields.');
  return value as Record<string, unknown>;
}
function role(value: unknown): 'editor' | 'viewer' {
  if (value !== 'editor' && value !== 'viewer') fail(400, 'Invalid role.');
  return value;
}
function integer(value: unknown, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) fail(400, 'Invalid number.');
  return value as number;
}
const invitationColumns = 'id, role, created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt", max_uses AS "maxUses", use_count AS "useCount"';
declare module 'fastify' { interface FastifyRequest { sharingSession: VerifiedWorkspaceSession | null } }

export async function registerSharingRoutes(app: FastifyInstance, pool: Pool, origin: string,
  getSession: (request: FastifyRequest) => Promise<VerifiedWorkspaceSession | null>, limits: DocumentLimits = defaultDocumentLimits,
  membershipChanged: (id: string) => Promise<void> = async () => {}) {
  await app.register(async routes => {
    routes.decorateRequest('sharingSession', null);
    routes.addHook('onRequest', async (request, reply) => {
      const session = await getSession(request);
      if (!session) throw new WorkspacePermissionError(401);
      const expected = request.headers['x-workspace-account-id'];
      if (expected !== undefined && expected !== session.userId) return reply.code(401).send({ code: 'ACCOUNT_CHANGED', error: 'Account changed.' });
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.origin !== origin) fail(403, 'Untrusted origin.');
      for (const value of Object.values(request.params as Record<string, string>)) if (!validWorkspaceId(value)) fail(400, 'Invalid identifier.');
      request.sharingSession = session;
    });
    const authorized = <T>(request: FastifyRequest, id: string, permission: WorkspacePermission,
      operation: Parameters<typeof withWorkspacePermission<T>>[4]) => withWorkspacePermission(pool, request.sharingSession, id, permission, operation);

    // Separate discovery keeps shared descriptors out of the personal autosave store.
    routes.get('/api/collaborative-workspaces', async request => withVerifiedWorkspaceSession(pool, request.sharingSession, async client => {
      const result = await client.query(`SELECT w.id, w.name, w.language, w.mode, w.version,
        CASE WHEN w.owner_id = $1 THEN 'owner' ELSE m.role END AS role,
        w.updated_at AS "updatedAt", w.participant_connection_limit AS "participantConnectionLimit"
        FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = $1
        WHERE w.mode = 'collaborative' AND (w.owner_id = $1 OR m.user_id IS NOT NULL)
        ORDER BY w.updated_at DESC, w.id`, [request.sharingSession!.userId]);
      return { workspaces: result.rows };
    }));
    routes.post<{ Params: { id: string } }>('/api/workspaces/:id/invitations', { bodyLimit: 4096 }, async (request, reply) => {
      const input = sharingFields(request.body === undefined ? {} : request.body, ['role', 'expiresInSeconds', 'maxUses']);
      const grant = role(input.role === undefined ? 'viewer' : input.role);
      const ttl = integer(input.expiresInSeconds === undefined ? DEFAULT_INVITATION_TTL_SECONDS : input.expiresInSeconds, 60, 604800);
      const uses = integer(input.maxUses === undefined ? 1 : input.maxUses, 1, 100);
      const result = await authorized(request, request.params.id, 'manageInvitations', async client => {
        const active = await client.query(`SELECT count(*)::int AS count FROM workspace_invitations
          WHERE workspace_id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp() AND use_count < max_uses`, [request.params.id]);
        if (active.rows[0].count >= 100) fail(409, 'Invitation limit reached.');
        const secret = createInvitationToken();
        const inserted = await client.query(`INSERT INTO workspace_invitations (workspace_id, token_hash, created_by, role, expires_at, max_uses)
          VALUES ($1, $2, $3, $4, statement_timestamp() + $5 * interval '1 second', $6) RETURNING ${invitationColumns}`,
        [request.params.id, secret.hash, request.sharingSession!.userId, grant, ttl, uses]);
        return { invitation: inserted.rows[0], token: secret.token };
      });
      return reply.code(201).send(result); // Only creation returns the bearer secret.
    });
    routes.get<{ Params: { id: string } }>('/api/workspaces/:id/invitations', async request => {
      const query = sharingFields(request.query, ['limit', 'offset']);
      const limit = integer(query.limit === undefined ? 50 : Number(query.limit), 1, 100);
      const offset = integer(query.offset === undefined ? 0 : Number(query.offset), 0, 1000000);
      return authorized(request, request.params.id, 'manageInvitations', async client => {
        const result = await client.query(`SELECT ${invitationColumns} FROM workspace_invitations WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [request.params.id, limit + 1, offset]);
        return { invitations: result.rows.slice(0, limit), nextOffset: result.rows.length > limit ? offset + limit : null };
      });
    });
    routes.delete<{ Params: { id: string; inviteId: string } }>('/api/workspaces/:id/invitations/:inviteId', async (request, reply) => {
      await authorized(request, request.params.id, 'manageInvitations', async client => {
        const result = await client.query(`UPDATE workspace_invitations SET revoked_at = COALESCE(revoked_at, clock_timestamp())
          WHERE workspace_id = $1 AND id = $2 RETURNING id`, [request.params.id, request.params.inviteId]);
        if (!result.rowCount) fail(404, 'Invitation not found.');
      });
      return reply.code(204).send();
    });
    routes.post('/api/invitations/join', { bodyLimit: 4096, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async request => {
      const input = sharingFields(request.body, ['token']);
      const hash = hashInvitationToken(input.token);
      if (!hash) fail(400, 'Invalid invitation.');
      return withVerifiedWorkspaceSession(pool, request.sharingSession, async client => {
        const lookup = await client.query('SELECT workspace_id FROM workspace_invitations WHERE token_hash = $1', [hash]);
        if (!lookup.rows.length) fail(404, 'Invitation unavailable.');
        const id = lookup.rows[0].workspace_id;
        const workspace = await client.query("SELECT owner_id FROM workspaces WHERE id = $1 AND mode = 'collaborative' FOR UPDATE", [id]);
        if (!workspace.rows.length) fail(404, 'Invitation unavailable.');
        const invite = await client.query(`SELECT id, role, use_count, max_uses, revoked_at IS NULL AND expires_at > clock_timestamp() AS valid
          FROM workspace_invitations WHERE workspace_id = $1 AND token_hash = $2 FOR UPDATE`, [id, hash]);
        const grant = invite.rows[0];
        if (!grant?.valid) fail(404, 'Invitation unavailable.');
        const user = request.sharingSession!.userId;
        const existing = await client.query('SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [id, user]);
        const existingRole = workspace.rows[0].owner_id === user ? 'owner' : existing.rows[0]?.role;
        if (existingRole) return { workspaceId: id, role: existingRole, alreadyMember: true };
        if (grant.use_count >= grant.max_uses) fail(404, 'Invitation unavailable.');
        const count = await client.query('SELECT count(*)::int AS count FROM workspace_members WHERE workspace_id = $1', [id]);
        if (count.rows[0].count >= 20) fail(409, 'Workspace member limit reached.');
        await client.query('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)', [id, user, grant.role]);
        // The schema checks expiry again here; any failure rolls membership back.
        try {
          const consumed = await client.query(`UPDATE workspace_invitations SET use_count = use_count + 1 WHERE id = $1
            AND revoked_at IS NULL AND expires_at > clock_timestamp() AND use_count < max_uses RETURNING id`, [grant.id]);
          if (!consumed.rowCount) fail(404, 'Invitation unavailable.');
        } catch (error) {
          // Expiry can cross the boundary between the SELECT and the schema's
          // final trigger check. Roll back the inserted membership in that case.
          if (error && typeof error === 'object' && 'code' in error && error.code === '23514') fail(404, 'Invitation unavailable.');
          throw error;
        }
        return { workspaceId: id, role: grant.role, alreadyMember: false };
      });
    });
    routes.get<{ Params: { id: string } }>('/api/workspaces/:id/members', async request => authorized(request, request.params.id, 'read', async (client, access) => {
      if (access.mode !== 'collaborative') fail(404, 'Workspace not found.');
      const result = await client.query(`SELECT u.id AS "userId", u.name, 'owner'::text AS role FROM workspaces w JOIN "user" u ON u.id = w.owner_id WHERE w.id = $1
        UNION ALL SELECT u.id AS "userId", u.name, m.role FROM workspace_members m JOIN "user" u ON u.id = m.user_id WHERE m.workspace_id = $1`, [request.params.id]);
      return { members: result.rows };
    }));
    for (const method of ['PATCH', 'DELETE'] as const) {
      routes.route<{ Params: { id: string; userId: string } }>({ method, url: '/api/workspaces/:id/members/:userId', bodyLimit: 4096,
        async handler(request, reply) {
          const newRole = method === 'PATCH' ? role(sharingFields(request.body, ['role']).role) : undefined;
          await authorized(request, request.params.id, 'manageMembers', async client => {
            const owner = await client.query('SELECT owner_id FROM workspaces WHERE id = $1', [request.params.id]);
            if (owner.rows[0].owner_id === request.params.userId) fail(409, 'Owner cannot be removed or reassigned.');
            const result = method === 'PATCH'
              ? await client.query('UPDATE workspace_members SET role = $3 WHERE workspace_id = $1 AND user_id = $2 RETURNING user_id', [request.params.id, request.params.userId, newRole])
              : await client.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 RETURNING user_id', [request.params.id, request.params.userId]);
            if (!result.rowCount) fail(404, 'Member not found.');
          });
          await membershipChanged(request.params.id);
          return reply.code(204).send();
        },
      });
    }
    routes.post<{ Params: { id: string } }>('/api/workspaces/:id/collaboration', { bodyLimit: 4096 }, async request => {
      const version = integer(sharingFields(request.body, ['version']).version, 1, 2147483647);
      return convertWorkspace(pool, request.sharingSession, request.params.id, version, limits);
    });
  });
}
