import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { getWorkspaceAccess } from './collaboration/permissions.js';

const fields = ['name', 'language', 'code', 'stdin'] as const;
type WorkspaceInput = { name: string; language: 'python' | 'cpp' | 'java'; code: string; stdin: string };
type Mutation = Partial<WorkspaceInput> & { version: number };

// JSON can escape every input byte as six ASCII bytes. Allow full-sized valid documents.
const bodyLimit = 512 * 1024;
const metadata = 'id, name, language, version, created_at AS "createdAt", updated_at AS "updatedAt"';
const document = metadata + ', code, stdin';

export function validWorkspaceId(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function validText(value: unknown, bytes: number): value is string {
  // PostgreSQL text cannot contain NUL; lone UTF-16 surrogates cannot round-trip as UTF-8.
  return typeof value === 'string' && !/[\u0000\uD800-\uDFFF]/u.test(value) && Buffer.byteLength(value, 'utf8') <= bytes;
}

export function validateWorkspaceInput(value: unknown, mode: 'create'): WorkspaceInput | null;
export function validateWorkspaceInput(value: unknown, mode: 'patch' | 'delete'): Mutation | null;
export function validateWorkspaceInput(value: unknown, mode: 'create' | 'patch' | 'delete'): WorkspaceInput | Mutation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const allowed: readonly string[] = mode === 'delete' ? ['version'] : mode === 'patch' ? [...fields, 'version'] : fields;
  if (Object.keys(input).some(key => !allowed.includes(key))) return null;
  if (mode === 'create' && (!Object.hasOwn(input, 'name') || !Object.hasOwn(input, 'language'))) return null;
  if (mode !== 'create' && (!Number.isInteger(input.version) || (input.version as number) < 1 || (input.version as number) > 2147483647)) return null;
  if (mode === 'patch' && !fields.some(key => Object.hasOwn(input, key))) return null;
  const result: Record<string, unknown> = mode === 'create' ? { code: '', stdin: '' } : { version: input.version };
  for (const key of fields) {
    if (!Object.hasOwn(input, key)) continue;
    const item = input[key];
    if (key === 'name') {
      if (!validText(item, 192) || !item.trim() || item.trim().length > 48) return null;
      result.name = item.trim();
    } else if (key === 'language') {
      if (item !== 'python' && item !== 'cpp' && item !== 'java') return null;
      result.language = item;
    } else {
      if (!validText(item, key === 'code' ? 65536 : 16384)) return null;
      result[key] = item;
    }
  }
  return result as WorkspaceInput | Mutation;
}

declare module 'fastify' {
  interface FastifyRequest { workspaceOwnerId: string }
}

export async function registerWorkspaceRoutes(app: FastifyInstance, pool: Pool, origin: string, getUserId: (request: FastifyRequest) => Promise<string | null>) {
  await app.register(async routes => {
    routes.decorateRequest('workspaceOwnerId', '');
    routes.addHook('onRequest', async (request, reply) => {
      const userId = await getUserId(request);
      if (!userId) return reply.code(401).send({ error: 'Sign in to access your workspaces.', code: 'UNAUTHENTICATED' });
      // A tab may still display account A after another tab replaces its cookie with B's.
      // This is a consistency precondition, never a source of authorization or ownership.
      const expectedAccount = request.headers['x-workspace-account-id'];
      if (expectedAccount !== undefined && expectedAccount !== userId) return reply.code(401).send({ error: 'Account changed. Refresh your session before continuing.', code: 'ACCOUNT_CHANGED' });
      request.workspaceOwnerId = userId;
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.origin !== origin) return reply.code(403).send({ error: 'Request origin is not allowed.', code: 'UNTRUSTED_ORIGIN' });
    });
    routes.get('/api/workspaces', async request => {
      const result = await pool.query(`SELECT ${metadata} FROM workspaces WHERE owner_id = $1 AND mode = 'personal' ORDER BY updated_at DESC, id ASC`, [request.workspaceOwnerId]);
      return { workspaces: result.rows };
    });
    routes.post('/api/workspaces', { bodyLimit }, async (request, reply) => {
      const input = validateWorkspaceInput(request.body, 'create');
      if (!input) return reply.code(400).send({ error: 'Invalid workspace fields.', code: 'INVALID_WORKSPACE' });
      const result = await pool.query(`INSERT INTO workspaces (owner_id, name, language, code, stdin) VALUES ($1, $2, $3, $4, $5) RETURNING ${document}`, [request.workspaceOwnerId, input.name, input.language, input.code, input.stdin]);
      return reply.code(201).header('location', '/api/workspaces/' + result.rows[0].id).send({ workspace: result.rows[0] });
    });
    routes.get<{ Params: { id: string } }>('/api/workspaces/:id', async (request, reply) => {
      if (!validWorkspaceId(request.params.id)) return reply.code(400).send({ error: 'Invalid workspace ID.', code: 'INVALID_WORKSPACE' });
      const result = await pool.query(`SELECT ${document} FROM workspaces WHERE id = $1 AND owner_id = $2 AND mode = 'personal'`, [request.params.id, request.workspaceOwnerId]);
      if (!result.rows.length) return reply.code(404).send({ error: 'Workspace not found.', code: 'WORKSPACE_NOT_FOUND' });
      return { workspace: result.rows[0] };
    });
    for (const method of ['PATCH', 'DELETE'] as const) {
      routes.route<{ Params: { id: string } }>({
        method, url: '/api/workspaces/:id', bodyLimit,
        async handler(request, reply) {
          const input = validateWorkspaceInput(request.body, method === 'PATCH' ? 'patch' : 'delete');
          if (!validWorkspaceId(request.params.id) || !input) return reply.code(400).send({ error: 'Invalid workspace fields or version.', code: 'INVALID_WORKSPACE' });
          const values = [request.params.id, request.workspaceOwnerId, input.version];
          const result = method === 'DELETE'
            ? await pool.query('DELETE FROM workspaces WHERE id = $1 AND owner_id = $2 AND mode = \'personal\' AND version = $3 RETURNING id', values)
            : await pool.query(`UPDATE workspaces SET name = COALESCE($4, name), language = COALESCE($5, language), code = COALESCE($6, code), stdin = COALESCE($7, stdin), updated_at = clock_timestamp(), version = version + 1 WHERE id = $1 AND owner_id = $2 AND mode = 'personal' AND version = $3 AND version < 2147483647 RETURNING ${document}`, [...values, input.name ?? null, input.language ?? null, input.code ?? null, input.stdin ?? null]);
          if (result.rows.length) return method === 'DELETE' ? reply.code(204).send() : { workspace: result.rows[0] };
          const access = await getWorkspaceAccess(pool, request.params.id, request.workspaceOwnerId);
          if (!access || access.role !== 'owner') return reply.code(404).send({ error: 'Workspace not found.', code: 'WORKSPACE_NOT_FOUND' });
          if (access.mode === 'collaborative') return reply.code(409).send({ error: 'Use collaborative workspace operations for this workspace.', code: 'COLLABORATION_REQUIRED' });
          return reply.code(409).send({ error: 'Workspace version conflict. Reload before trying again.', code: 'VERSION_CONFLICT' });
        },
      });
    }
  });
}
