import type { Language } from './model.ts';

export interface WorkspaceFields { name: string; language: Language; code: string; stdin: string }
export interface ServerWorkspace extends WorkspaceFields { id: string; version: number; createdAt: string; updatedAt: string }
export type WorkspaceMetadata = Omit<ServerWorkspace, 'code' | 'stdin'>;
export class WorkspaceApiError extends Error {
  status: number;
  constructor(status: number) {
    super(status === 401 ? 'Session expired. Sign in again to recover your edits.' : status === 409 ? 'This workspace changed elsewhere. Your edits are preserved.' : status === 404 ? 'Workspace no longer available. Save your edits as a new copy.' : status === 400 ? 'Workspace contains invalid fields or unsupported text. Check the name and content limits.' : 'Workspace request failed. Check your connection and retry.');
    this.status = status;
  }
}
export interface WorkspaceApi {
  list(): Promise<WorkspaceMetadata[]>;
  get(id: string): Promise<ServerWorkspace>;
  create(fields: WorkspaceFields): Promise<ServerWorkspace>;
  patch(id: string, fields: WorkspaceFields, version: number): Promise<ServerWorkspace>;
  remove(id: string, version: number): Promise<void>;
}
export function createWorkspaceApi(fetcher: typeof fetch = fetch, expectedAccount: () => string | null = () => null): WorkspaceApi {
  async function request(method: string, id = '', body?: unknown) {
    let response: Response;
    const account = expectedAccount();
    try {
      response = await fetcher('/api/workspaces' + (id ? '/' + encodeURIComponent(id) : ''), {
        method, credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(10000),
        headers: { ...(account ? { 'x-workspace-account-id': account } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch { throw new WorkspaceApiError(0); }
    if (!response.ok) throw new WorkspaceApiError(response.status);
    return response.status === 204 ? undefined : response.json();
  }
  return {
    list: async () => (await request('GET')).workspaces,
    get: async id => (await request('GET', id)).workspace,
    create: async fields => (await request('POST', '', workspaceFields(fields))).workspace,
    patch: async (id, fields, version) => (await request('PATCH', id, { ...workspaceFields(fields), version })).workspace,
    remove: async (id, version) => { await request('DELETE', id, { version }); },
  };
}
export function workspaceFields(value: WorkspaceFields): WorkspaceFields {
  return { name: value.name, language: value.language, code: value.code, stdin: value.stdin };
}
