import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [{
    name: 'patched-monaco-sanitizer',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source.endsWith('/dompurify/dompurify.js') && importer?.replaceAll('\\', '/').includes('/monaco-editor/esm/')) {
        return fileURLToPath(import.meta.resolve('dompurify'));
      }
    },
    generateBundle() {
      const modules = [...this.getModuleIds()].map(id => id.replaceAll('\\', '/'));
      if (modules.some(id => id.includes('/monaco-editor/esm/') && id.endsWith('/dompurify/dompurify.js'))
        || !modules.some(id => id.endsWith('/dompurify/dist/purify.es.mjs'))) {
        this.error('Monaco must bundle the patched DOMPurify dependency.');
      }
    },
  }, react()],
  server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy: { '/api': { target: 'http://127.0.0.1:3001', changeOrigin: false, ws: true } } },
  build: { chunkSizeWarningLimit: 600 },
});
