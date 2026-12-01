import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const scope = 'https://crm.example.test/crm/';
const source = readFileSync(new URL('../offline-shell.mjs', import.meta.url), 'utf8');

function worker(fetch) {
  const handlers = {};
  runInNewContext(source, {
    self: { registration: { scope }, addEventListener: (type, listener) => { handlers[type] = listener; } },
    __CRM_ASSETS__: ['assets/main-A123.js'],
    __CRM_HTML__: '<title>CRM</title>',
    __CRM_VERSION__: 'fixture',
    URL, Response, AbortController, clearTimeout, setTimeout, fetch,
  });
  return (suffix = '', options = {}) => {
    let response;
    handlers.fetch({
      request: { url: new URL(suffix, scope).href, mode: 'navigate', method: 'GET', headers: new Headers(), ...options },
      respondWith: value => { response = value; },
    });
    return response;
  };
}

describe('offline CRM shell', () => {
  it('preserves successful and denied navigation responses, including during a rollback', async () => {
    for (const status of [200, 401, 403, 404]) {
      const live = new Response('live', { status });
      expect(await worker(async () => live)()).toBe(live);
    }
  });

  it('returns the empty shell when offline, at a bad gateway, or when navigation hangs', async () => {
    const offline = worker(async () => { throw new TypeError('offline'); });
    expect(await (await offline('index.html')).text()).toBe('<title>CRM</title>');
    for (const status of [502, 503, 504]) {
      expect(await (await worker(async () => new Response('', { status }))()).text()).toBe('<title>CRM</title>');
    }
    vi.useFakeTimers();
    try {
      const hung = worker((request, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('timed out')));
      }));
      const pending = hung();
      await vi.runAllTimersAsync();
      expect(await (await pending).text()).toBe('<title>CRM</title>');
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes API and MCP calls, cross-origin navigations, bearer requests and all writes to the network', () => {
    const dispatch = worker(vi.fn());
    expect(dispatch('api/v1/today')).toBeUndefined();
    expect(dispatch('crm-mcp')).toBeUndefined();
    expect(dispatch('https://elsewhere.example.test/crm/')).toBeUndefined();
    expect(dispatch('assets/main-A123.js', { headers: new Headers({ Authorization: 'Bearer synthetic' }) })).toBeUndefined();
    expect(dispatch('', { method: 'POST' })).toBeUndefined();
  });
});
