import { WorkspaceApiError, workspaceFields } from './workspace-api.ts';
import type { ServerWorkspace, WorkspaceApi, WorkspaceFields } from './workspace-api.ts';

export type SyncStatus = 'saved' | 'unsaved' | 'saving' | 'conflict' | 'error';
export interface WorkspaceEntry { value: ServerWorkspace; status: SyncStatus; message: string; revision: number }
type RecoveryStorage = Pick<Storage, 'getItem' | 'setItem'>;

// Framework-independent controller: account epochs guard all asynchronous completions.
export class WorkspaceStore {
  owner: string | null = null;
  entries: WorkspaceEntry[] = [];
  activeId = '';
  loading = false;
  loaded = false;
  busy = false;
  error = '';
  recoveryError = '';
  locked = false;
  private epoch = 0;
  private listeners = new Set<() => void>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private inflight = new Set<string>();
  private recovery = new Map<string, WorkspaceEntry[]>();
  private blockedRecovery = new Set<string>();
  private storage: RecoveryStorage | undefined;
  private api: WorkspaceApi;
  private delay: number;
  private onUnauthorized: () => void;
  constructor(api: WorkspaceApi, storage?: RecoveryStorage, delay = 700, onUnauthorized = () => {}) {
    this.api = api; this.storage = storage; this.delay = delay; this.onUnauthorized = onUnauthorized;
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private emit() {
    if (this.owner) this.recovery.set(this.owner, structuredClone(this.entries.filter(entry => entry.status !== 'saved')));
    if (this.owner && !this.storage) this.recoveryError = 'Recovery storage unavailable. Download unsaved work before leaving.';
    if (this.owner && this.blockedRecovery.has(this.owner)) {
      this.recoveryError = 'Existing recovery data could not be read and was left untouched. Current edits are kept in this tab; download before leaving.';
    } else if (this.owner && this.storage) {
      try {
        this.storage.setItem('codetogether.account.v1.' + this.owner, JSON.stringify(this.entries.filter(entry => entry.status !== 'saved')));
        this.recoveryError = '';
      } catch { this.recoveryError = 'Recovery storage unavailable. Download unsaved work before leaving.'; }
    }
    this.listeners.forEach(listener => listener());
  }
  private failure(error: unknown, entry?: WorkspaceEntry) {
    const message = error instanceof Error ? error.message : 'Workspace request failed.';
    if (entry) {
      entry.status = error instanceof WorkspaceApiError && [409, 404].includes(error.status) ? 'conflict' : 'error';
      entry.message = message;
    } else this.error = message;
    if (error instanceof WorkspaceApiError && error.status === 401) { this.locked = true; this.onUnauthorized(); }
  }
  async activate(owner: string | null) {
    this.epoch++;
    this.timers.forEach(clearTimeout); this.timers.clear(); this.inflight.clear();
    this.owner = owner; this.entries = []; this.activeId = ''; this.error = ''; this.busy = false; this.locked = false;
    this.recoveryError = ''; this.loading = false; this.loaded = false;
    if (!owner) { this.emit(); return; }
    // Recovery is never loaded for a guest or a different authenticated owner.
    try {
      const recovered: unknown = this.recovery.get(owner) ?? JSON.parse(this.storage?.getItem('codetogether.account.v1.' + owner) ?? '[]');
      if (!Array.isArray(recovered)) throw new Error();
      if (!recovered.every(entry => {
        const value = entry?.value;
        return value && typeof value.id === 'string' && typeof value.name === 'string' && ['python', 'cpp', 'java'].includes(value.language)
          && typeof value.code === 'string' && typeof value.stdin === 'string' && Number.isInteger(value.version) && value.version > 0
          && typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt))
          && typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt));
      }) || new Set(recovered.map(entry => entry.value.id)).size !== recovered.length) throw new Error();
      this.entries = (recovered as WorkspaceEntry[]).map(entry => ({ ...entry, status: 'unsaved', message: 'Recovered edits; checking server version.', revision: 1 }));
    } catch { this.blockedRecovery.add(owner); }
    await this.load();
  }
  async load() {
    if (!this.owner || this.loading || this.inflight.size || this.busy) return;
    const epoch = this.epoch;
    this.loading = true; this.error = ''; this.emit();
    try {
      const metadata = await this.api.list();
      // Sequential detail reads bound database pressure and preserve partial recovery on failure.
      const documents: ServerWorkspace[] = [];
      for (const row of metadata) {
        if (epoch !== this.epoch) return;
        documents.push(await this.api.get(row.id));
      }
      if (epoch !== this.epoch) return;
      const dirty = this.entries.filter(entry => entry.status !== 'saved');
      this.entries = documents.map(value => {
        const local = dirty.find(entry => entry.value.id === value.id);
        if (!local) return { value, status: 'saved', message: '', revision: 0 };
        const same = JSON.stringify(workspaceFields(local.value)) === JSON.stringify(workspaceFields(value));
        if (same) return { value, status: 'saved', message: '', revision: 0 };
        return local.value.version === value.version
          ? { ...local, status: 'error', message: 'Recovered edits are not saved to your account. Retry save when the service is available, or keep a new copy.' }
          : { ...local, status: 'conflict', message: 'The server version changed. Your recovered edits are preserved; keep a copy or reload the server document.' } satisfies WorkspaceEntry;
      });
      for (const entry of dirty) if (!documents.some(value => value.id === entry.value.id)) this.entries.push({ ...entry, status: 'conflict', message: 'This document was deleted. Your edits can be saved as a new copy.' });
      if (!this.entries.some(entry => entry.value.id === this.activeId)) this.activeId = this.entries[0]?.value.id ?? '';
      this.loaded = true;
    } catch (error) { if (epoch === this.epoch) this.failure(error); }
    finally { if (epoch === this.epoch) { this.loading = false; this.emit(); } }
  }
  select(id: string) { this.activeId = id; this.emit(); }
  edit(id: string, patch: Partial<WorkspaceFields>) {
    const entry = this.entries.find(item => item.value.id === id);
    if (!entry || this.loading || this.busy || this.locked) return false;
    if (Object.entries(patch).every(([key, value]) => entry.value[key as keyof WorkspaceFields] === value)) return true;
    entry.value = { ...entry.value, ...patch }; entry.revision++;
    if (entry.status !== 'conflict' && entry.status !== 'error') { entry.status = 'unsaved'; this.schedule(id); }
    this.emit();
    return true;
  }
  private schedule(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => { this.timers.delete(id); void this.save(id); }, this.delay));
  }
  async save(id: string) {
    const entry = this.entries.find(item => item.value.id === id);
    if (!this.owner || this.locked || !entry || this.inflight.has(id) || entry.status === 'conflict' || entry.status === 'saved') return;
    if (this.loading || this.busy) { this.schedule(id); return; }
    const epoch = this.epoch, revision = entry.revision;
    this.inflight.add(id); entry.status = 'saving'; entry.message = ''; this.emit();
    try {
      const saved = await this.api.patch(id, workspaceFields(entry.value), entry.value.version);
      if (epoch !== this.epoch) return;
      if (revision === entry.revision) { entry.value = saved; entry.status = 'saved'; }
      else { entry.value = { ...entry.value, version: saved.version, updatedAt: saved.updatedAt }; entry.status = 'unsaved'; this.schedule(id); }
    } catch (error) { if (epoch === this.epoch) this.failure(error, entry); }
    finally { if (epoch === this.epoch) { this.inflight.delete(id); this.emit(); } }
  }
  async create(fields: WorkspaceFields): Promise<boolean> {
    return this.createWorkspace(fields);
  }
  async keepEditsAsCopy(id: string): Promise<boolean> {
    const source = this.entries.find(entry => entry.value.id === id);
    if (!source || source.status === 'saved' || source.status === 'saving' || this.inflight.has(id)) return false;
    return this.createWorkspace(workspaceFields(source.value), source);
  }
  private async createWorkspace(fields: WorkspaceFields, source?: WorkspaceEntry): Promise<boolean> {
    if (!this.owner || this.loading || this.busy || this.locked) return false;
    const epoch = this.epoch;
    if (source) { clearTimeout(this.timers.get(source.value.id)); this.timers.delete(source.value.id); }
    this.busy = true; this.error = ''; this.emit();
    try {
      const value = await this.api.create(workspaceFields(fields));
      if (epoch !== this.epoch) return false;
      this.entries.push({ value, status: 'saved', message: '', revision: 0 }); this.activeId = value.id;
      if (source) {
        // Only release local recovery after POST acknowledges an independent copy.
        // Refresh the original with GET; never PATCH the losing edits back to it.
        try {
          const original = await this.api.get(source.value.id);
          if (epoch !== this.epoch) return false;
          this.entries = this.entries.map(entry => entry === source ? { value: original, status: 'saved', message: '', revision: 0 } : entry);
        } catch (error) {
          if (epoch !== this.epoch) return false;
          if (error instanceof WorkspaceApiError && error.status === 404) {
            this.entries = this.entries.filter(entry => entry !== source);
          } else {
            this.failure(error);
            this.error = 'Your copy was saved, but the original could not be reloaded. Its local edits are still preserved. ' + this.error;
          }
        }
      }
      return true;
    } catch (error) {
      if (epoch === this.epoch) {
        this.failure(error);
        if (error instanceof WorkspaceApiError && error.status === 0) this.error += ' Creation may have reached the server; refresh the list before creating again.';
      }
      return false;
    }
    finally { if (epoch === this.epoch) { this.busy = false; this.emit(); } }
  }
  async remove(id: string) {
    const entry = this.entries.find(item => item.value.id === id);
    if (!entry || !this.owner || this.locked || this.busy || this.loading || this.inflight.has(id) || entry.status !== 'saved') return;
    const epoch = this.epoch; this.busy = true; this.emit();
    try {
      await this.api.remove(id, entry.value.version);
      if (epoch !== this.epoch) return;
      this.entries = this.entries.filter(item => item !== entry);
      this.activeId = this.entries[0]?.value.id ?? '';
    } catch (error) { if (epoch === this.epoch) this.failure(error, entry); }
    finally { if (epoch === this.epoch) { this.busy = false; this.emit(); } }
  }
  async reload(id: string) {
    if (this.busy || this.loading || this.inflight.has(id) || this.locked) return;
    const epoch = this.epoch; this.busy = true; this.emit();
    try {
      const value = await this.api.get(id);
      if (epoch !== this.epoch) return;
      this.entries = this.entries.map(entry => entry.value.id === id ? { value, status: 'saved', message: '', revision: 0 } : entry);
    } catch (error) {
      if (epoch === this.epoch) {
        if (error instanceof WorkspaceApiError && error.status === 404) {
          this.entries = this.entries.filter(entry => entry.value.id !== id);
          this.activeId = this.entries[0]?.value.id ?? '';
        } else this.failure(error);
      }
    }
    finally { if (epoch === this.epoch) { this.busy = false; this.emit(); } }
  }
}
