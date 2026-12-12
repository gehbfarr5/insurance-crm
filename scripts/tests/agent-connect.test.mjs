import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {clients, endpoint, fragment} from '../agent-connect.mjs';

const base = 'https://test.invalid/team/crm/';
const url = base + 'crm-agent-mcp';
const script = fileURLToPath(new URL('../agent-connect.mjs', import.meta.url));
test('保留挂载前缀，不读取令牌，不把旧接口误当新地址', () => {
  for (const client of clients) {
    assert.equal(endpoint(base, client), url);
    assert.equal(endpoint('https://test.invalid', client), 'https://test.invalid/crm-agent-mcp');
    const marker = 'synthetic-secret-must-not-be-emitted';
    const env = Object.fromEntries(['GEMINI', 'CLAUDE_CODE', 'OPENCLAW', 'CODEX'].map(x => ['BAOGU_' + x + '_TOKEN', marker]));
    const result = spawnSync(process.execPath, [script, client, base], {encoding:'utf8', env});
    assert.equal(result.status, 0, client);
    assert.ok(result.stdout.includes(url));
    assert.ok(!(result.stderr + result.stdout).includes(marker));
    if (typeof fragment(client, base) === 'object') assert.deepEqual(JSON.parse(result.stdout), fragment(client, base));
  }
});

test('各平台使用各自的字段和授权方式', () => {
  assert.match(fragment('codex', base), /bearer_token_env_var = "BAOGU_CODEX_TOKEN"/);
  const claude = fragment('claude-code', base).mcpServers.baogu;
  assert.equal(claude.type, 'http');
  assert.equal(claude.headers.Authorization, 'Bearer $' + '{BAOGU_CLAUDE_CODE_TOKEN}');
  assert.equal(fragment('gemini', base).mcpServers.baogu.url, url);
  assert.deepEqual(fragment('antigravity', base).mcpServers.baogu, {serverUrl:url});
  assert.equal(fragment('openclaw', base).mcp.servers.baogu.toolFilter.include.length, 5);
  assert.equal(fragment('bailian', base).mcpServers.baogu.type, 'streamableHttp');
  for (const client of ['chatgpt','claude','muse','dify']) assert.equal(fragment(client,base), url);
});

test('只接受不带凭据的基础地址，HTTP 仅允许本地测试', () => {
  assert.equal(endpoint('http://127.0.0.1:3100/crm', 'codex'), 'http://127.0.0.1:3100/crm/crm-agent-mcp');
  for (const invalid of ['http://other.invalid','https://secret@test.invalid/crm', base+'?key=secret',
    base+'#secret',base+'a/../b',base+'%2e',base+'crm-mcp',url+'/',base+'$HOST',base+'x\nabc']) {
    assert.throws(() => endpoint(invalid, 'codex'));
  }
  assert.throws(() => endpoint('https://test.invalid:8080', 'claude'));
  assert.throws(() => endpoint('https://localhost', 'chatgpt'));
  assert.throws(() => fragment('other', base));
  const r = spawnSync(process.execPath, [script, 'codex', base, 'secret-test'], {encoding:'utf8', env:{}});
  assert.equal(r.status, 1);
  assert.ok(!(r.stderr+r.stdout).includes('secret-test'));
});
