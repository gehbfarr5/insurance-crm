#!/usr/bin/env node
// Print one merge fragment. Never inspect credentials, write a profile, or contact a server.
import {pathToFileURL} from 'node:url';

export const clients = [
  'codex', 'claude', 'claude-code', 'chatgpt', 'antigravity',
  'gemini', 'openclaw', 'muse', 'bailian', 'dify',
];
const local = new Set(['codex', 'claude-code', 'gemini', 'antigravity', 'openclaw']);
const usage = 'node scripts/agent-connect.mjs <' + clients.join('|') + '> <https://example.invalid/crm>';

export function endpoint(base, client) {
  if (!clients.includes(client)) throw Error('请选择支持的客户端');
  // A base is a public mount, never a credential, template or already-expanded RPC URL.
  let url;
  try { url = new URL(base); } catch { throw Error('请输入完整的 CRM 基础地址'); }
  const loopback = local.has(client) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw Error('请使用 HTTPS，只有本地客户端测试可以使用 HTTP 回环地址');
  }
  if (url.username || url.password || /[?#@$\\\s{}]/u.test(base) ||
      /\/\.{1,2}(?:\/|$)|%/.test(base) || !/^\/(?:[a-zA-Z0-9_.~-]+\/)*[a-zA-Z0-9_.~-]*$/.test(url.pathname) ||
      /\/crm-(?:agent-)?mcp\/?$/.test(url.pathname)) {
    throw Error('请输入基础地址，保留部署前缀，去掉凭据、参数、片段和 MCP 路径');
  }
  if (!local.has(client) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw Error('该接入方式需要平台可访问的 HTTPS 地址');
  }
  if (client === 'claude' && url.port) throw Error('Claude 云端连接器要求 HTTPS 443');
  return url.origin + url.pathname.replace(/\/$/, '') + '/crm-agent-mcp';
}

export function fragment(client, base) {
  const url = endpoint(base, client);
  const server = baogu => ({mcpServers: {baogu}});
  const header = variable => ({Authorization: 'Bearer $' + '{BAOGU_' + variable + '_TOKEN}'});
  switch (client) {
    case 'codex':
      return '[mcp_servers.baogu]\nurl = ' + JSON.stringify(url) + '\nbearer_token_env_var = "BAOGU_CODEX_TOKEN"';
    case 'claude-code':
      return server({type: 'http', url, headers: header('CLAUDE_CODE')});
    case 'gemini':
      return server({type: 'http', url, headers: header('GEMINI')});
    case 'antigravity':
      // agy 1.5.30 sends template text literally in custom headers. Prefer OAuth.
      return server({serverUrl: url});
    case 'openclaw':
      return {mcp: {servers: {baogu: {
        transport: 'streamable-http', url, headers: header('OPENCLAW'),
        toolFilter: {include: ['find_customers', 'customer_brief', 'open_followups', 'proposal_status', 'propose_followup']},
      }}}};
    case 'bailian':
      // Dynamic header value supplied by the caller to the Managed Agents session.
      return server({type: 'streamableHttp', url, headers: {Authorization: '$' + '{Authorization}'}});
    case 'muse':
    case 'dify':
    case 'chatgpt':
    case 'claude':
      // UI-driven registration: print only the URL, not an invented import format.
      return url;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [client, base] = process.argv.slice(2);
    if (client === '--help') console.log(usage + '\n配置方法见 docs/agent-connect.md');
    else {
      if (process.argv.length !== 4) throw Error(usage);
      const result = fragment(client, base);
      console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
