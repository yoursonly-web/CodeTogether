import { Worker } from 'node:worker_threads';

export interface DocumentLimits {
  maxSnapshotBytes: number; maxUpdateBytes: number; maxStructs: number;
  maxClients: number; maxUnits: number; timeoutMs: number; maxConcurrent: number;
}
export const defaultDocumentLimits: Readonly<DocumentLimits> = Object.freeze({
  maxSnapshotBytes: 2097152, maxUpdateBytes: 524288, maxStructs: 20000,
  maxClients: 1000, maxUnits: 262144, timeoutMs: 1500, maxConcurrent: 2,
});
export function readDocumentLimits(env: NodeJS.ProcessEnv): DocumentLimits {
  const result = { ...defaultDocumentLimits };
  for (const [key, name, min, max] of [
    ['maxSnapshotBytes', 'CRDT_MAX_SNAPSHOT_BYTES', 1024, 2097152], ['maxUpdateBytes', 'CRDT_MAX_UPDATE_BYTES', 64, 524288],
    ['maxStructs', 'CRDT_MAX_STRUCTS', 100, 50000], ['maxClients', 'CRDT_MAX_CLIENTS', 1, 2000],
    ['maxUnits', 'CRDT_MAX_UNITS', 81920, 524288], ['timeoutMs', 'CRDT_VALIDATION_TIMEOUT_MS', 100, 5000],
    ['maxConcurrent', 'CRDT_VALIDATION_CONCURRENCY', 1, 8],
  ] as const) {
    const value = env[name] === undefined ? result[key] : Number(env[name]);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error('Invalid CRDT resource configuration.');
    result[key] = value;
  }
  return result;
}
export class DocumentError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string) { super(code); }
}
export interface DocumentSnapshot { state: Uint8Array; code: string; stdin: string; reply?: Uint8Array }
type Task = { kind: 'initialize'; code: string; stdin: string }
  | { kind: 'reconstruct'; state: Uint8Array } | { kind: 'update'; state: Uint8Array; update: Uint8Array }
  | { kind: 'sync'; state: Uint8Array; vector: Uint8Array };
const workerFailures = { timeouts: 0, errors: 0, abnormalExits: 0 };
export const getDocumentWorkerFailures = () => ({ ...workerFailures });
// Worker URL injection is for internal lifecycle tests, never request input.
export class DocumentValidator {
  private running = 0;
  constructor(private readonly workerUrl = new URL('./document-worker.mjs', import.meta.url)) {}
  get activeWorkers() { return this.running; }
  async validate(task: Task, limits: DocumentLimits): Promise<DocumentSnapshot> {
    if (task.kind !== 'initialize' && (!(task.state instanceof Uint8Array) || !task.state.length || task.state.length > limits.maxSnapshotBytes)) throw new DocumentError(413, 'DOCUMENT_LIMIT');
    if (task.kind === 'update' && (!(task.update instanceof Uint8Array) || !task.update.length || task.update.length > limits.maxUpdateBytes)) throw new DocumentError(413, 'UPDATE_LIMIT');
    if (task.kind === 'sync' && (!(task.vector instanceof Uint8Array) || task.vector.length > limits.maxClients * 16 + 16)) throw new DocumentError(413, 'VECTOR_LIMIT');
    if (task.kind === 'initialize' && (typeof task.code !== 'string' || typeof task.stdin !== 'string' || Buffer.byteLength(task.code) > 65536 || Buffer.byteLength(task.stdin) > 16384)) throw new DocumentError(413, 'DOCUMENT_LIMIT');
    if (this.running >= limits.maxConcurrent) throw new DocumentError(503, 'VALIDATION_BUSY');
    this.running++;
    let worker: Worker | undefined;
    try {
      return await new Promise<DocumentSnapshot>((resolve, reject) => {
      let result: DocumentSnapshot | { invalid: true; resync?: boolean } | undefined;
      worker = new Worker(this.workerUrl, {
        workerData: { task, limits }, execArgv: [], stdout: true, stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      });
      worker.stdout?.resume(); worker.stderr?.resume(); // Never log document contents.
      const timer = setTimeout(() => { workerFailures.timeouts++; reject(new DocumentError(422, 'VALIDATION_TIMEOUT')); }, limits.timeoutMs);
      worker.once('message', message => {
        if (message && (message.invalid === true || (message.state instanceof Uint8Array
          && message.state.length <= limits.maxSnapshotBytes && typeof message.code === 'string' && typeof message.stdin === 'string'
          && (task.kind !== 'sync' || (message.reply instanceof Uint8Array && message.reply.length <= limits.maxSnapshotBytes + 16))))) result = message;
      });
      worker.once('messageerror', () => { clearTimeout(timer); reject(new DocumentError(422, 'VALIDATION_PROTOCOL')); });
      worker.once('error', (error: Error & { code?: string }) => {
        workerFailures.errors++;
        clearTimeout(timer);
        reject(new DocumentError(422, error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'VALIDATION_MEMORY' : 'VALIDATION_FAILED'));
      });
      worker.once('exit', code => {
        clearTimeout(timer);
        if (code !== 0 || !result) { workerFailures.abnormalExits++; reject(new DocumentError(422, 'VALIDATION_FAILED')); }
        else if ('invalid' in result) reject(result.resync ? new DocumentError(409, 'RESYNC_REQUIRED') : new DocumentError(422, 'INVALID_DOCUMENT'));
        else resolve(result);
      });
      });
    } finally {
      try { if (worker && worker.threadId !== -1) await worker.terminate(); }
      finally { this.running--; }
    }
  }
}
const validator = new DocumentValidator();
export const initializeDocument = (code: string, stdin: string, limits = defaultDocumentLimits) => validator.validate({ kind: 'initialize', code, stdin }, limits);
export const reconstructDocument = (state: Uint8Array, limits = defaultDocumentLimits) => validator.validate({ kind: 'reconstruct', state }, limits);
export const validateDocumentUpdate = (state: Uint8Array, update: Uint8Array, limits = defaultDocumentLimits) => validator.validate({ kind: 'update', state, update }, limits);
export const synchronizeDocument = (state: Uint8Array, vector: Uint8Array, limits = defaultDocumentLimits) => validator.validate({ kind: 'sync', state, vector }, limits);
