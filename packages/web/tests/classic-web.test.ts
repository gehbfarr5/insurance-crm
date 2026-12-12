import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classicAvailable, classicPath } from '../src/components/ClassicWorkspace.js';

const document = '<meta name="crm-workspace" content="classic-1.8.2"><script src="./assets/old.js"></script>';
const merge = fileURLToPath(new URL('../../../scripts/classic-web.mjs', import.meta.url));
afterEach(() => { vi.unstubAllGlobals(); });

describe('optional 1.8.2 workspace', () => {
  it('detects only a marked classic entry and keeps API calls and the return link under the same prefix', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(document))
      .mockResolvedValueOnce(new Response('<title>CRM</title>'))
      .mockResolvedValueOnce(new Response(document, {status:503}))
      .mockRejectedValueOnce(new TypeError('offline'));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    expect(await classicAvailable(signal)).toBe(true);
    expect(fetch).toHaveBeenCalledWith(classicPath, expect.objectContaining({signal, cache:'no-store'}));
    for (let i = 0; i < 3; i++) expect(await classicAvailable(signal)).toBe(false);
    for (const root of ['https://crm.example.test/', 'https://crm.example.test/apps/crm/']) {
      const location = new URL(classicPath, root);
      expect(new URL('./', location).href).toBe(root);
      expect(new URL('api/v1/dashboard', location).href).toBe(root + 'api/v1/dashboard');
    }
  });

  it('merges assets without replacing the new client, its service worker or mismatched content', () => {
    const root = mkdtempSync(join(tmpdir(), 'crm-classic-test-'));
    try {
      const stage = join(root, 'old'), out = join(root, 'out');
      const run = () => execFileSync(process.execPath, [merge, 'merge', stage, out], {
        env: {...process.env, CRM_CLASSIC_REQUIRED:'true'}, stdio:'pipe',
      });
      mkdirSync(join(out, 'assets'), {recursive:true});
      writeFileSync(join(out, 'index.html'), 'current');
      writeFileSync(join(out, 'sw.js'), 'current worker');
      expect(run).toThrow(/Missing packages/);
      mkdirSync(join(stage, 'assets'), {recursive:true});
      writeFileSync(join(stage, 'index.html'), document);
      expect(run).toThrow(/Missing classic entry assets/);
      writeFileSync(join(stage, 'assets/old.js'), '({href:"tel:123"})');
      expect(run).toThrow(/direct dial action/);
      writeFileSync(join(stage, 'assets/old.js'), 'old');
      writeFileSync(join(stage, 'sw.js'), 'old worker');
      run();
      run();
      expect(readFileSync(join(out, 'index.html'), 'utf8')).toBe('current');
      expect(readFileSync(join(out, 'sw.js'), 'utf8')).toBe('current worker');
      expect(readFileSync(join(out, 'classic.html'), 'utf8')).toBe(document);
      writeFileSync(join(stage, 'assets/old.js'), 'different');
      expect(run).toThrow(/Asset collision/);
      expect(readFileSync(join(out, 'assets/old.js'), 'utf8')).toBe('old');
    } finally { rmSync(root, {recursive:true, force:true}); }
  });
});
