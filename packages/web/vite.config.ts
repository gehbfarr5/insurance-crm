import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

function offlineShell(): Plugin {
  return {
    name: 'crm-offline-shell',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      const index = bundle['index.html'];
      if (index?.type !== 'asset') this.error('Missing CRM entry HTML');
      const html = String(index.source);
      const files = Object.keys(bundle).filter(name => name.startsWith('assets/') && !name.endsWith('.map')).sort();
      const template = readFileSync(new URL('./offline-shell.mjs', import.meta.url), 'utf8');
      const version = createHash('sha256').update(html + JSON.stringify(files) + template).digest('hex').slice(0, 16);
      const source = template.replace('__CRM_ASSETS__', () => JSON.stringify(files))
        .replace('__CRM_HTML__', () => JSON.stringify(html)).replace('__CRM_VERSION__', () => JSON.stringify(version));
      this.emitFile({type:'asset',fileName:'sw.js',source});
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), offlineShell()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3100',
      '/crm-mcp': 'http://127.0.0.1:3100',
      '/crm-agent-mcp': 'http://127.0.0.1:3100',
      '/.well-known/oauth-protected-resource': 'http://127.0.0.1:3100',
      '/health': 'http://127.0.0.1:3100',
    },
  },
});
