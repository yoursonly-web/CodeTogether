import { cp } from 'node:fs/promises';
await cp(new URL('../src/db/migrations/', import.meta.url), new URL('../dist/db/migrations/', import.meta.url), { recursive: true });
await cp(new URL('../src/collaboration/document-worker.mjs', import.meta.url), new URL('../dist/collaboration/document-worker.mjs', import.meta.url));
