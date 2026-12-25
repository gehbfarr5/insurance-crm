export interface WeixinDoctorCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface WeixinDoctorResult {
  ok: boolean;
  checks: WeixinDoctorCheck[];
  error?: string;
}

export interface WeixinSessionEntry {
  username: string;
  chat: string;
  chat_type: string;
  is_group: boolean;
  unread: number | null;
  time: string | null;
  timestamp: number | null;
  last_msg_type: string | null;
  last_sender?: string | null;
  summary?: string | null;
}

export interface WeixinMessageEntry {
  local_id: number;
  sender: string;
  sender_username?: string | null;
  time: string;
  timestamp: number;
  type: string;
  type_id: string;
  content: string;
}

export interface WeixinHistoryResult {
  chat: string;
  username: string;
  is_group: boolean;
  messages: WeixinMessageEntry[];
  meta?: {
    status?: string;
    unknown_shards?: string[];
  };
}

export interface WeixinGroupMember {
  username: string;
  display: string;
  contact_display: string;
  group_nickname: string;
  is_owner: boolean;
}

export interface WeixinMcpTransport {
  readonly configured: boolean;
  doctor(): Promise<WeixinDoctorResult>;
  initKeys(force?: boolean): Promise<Record<string, unknown>>;
  listSessions(limit?: number): Promise<{ sessions: WeixinSessionEntry[]; meta?: { status?: string } }>;
  getHistory(params: { chat: string; limit?: number; since?: string }): Promise<WeixinHistoryResult>;
  listMembers?(chat: string): Promise<WeixinGroupMember[]>;
}

const READ_ONLY_TOOL_ALLOWLIST = new Set(['wx_doctor', 'wx_init', 'wx_sessions', 'wx_history', 'wx_members']);

function parseJsonRpcEnvelope(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('WeChat MCP 返回空响应');
  if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line && line !== '[DONE]');
    if (dataLines.length === 0) throw new Error('WeChat MCP SSE 响应无数据');
    return JSON.parse(dataLines[dataLines.length - 1]!) as Record<string, unknown>;
  }
  return JSON.parse(trimmed) as Record<string, unknown>;
}

export class HttpWeixinMcpClient implements WeixinMcpTransport {
  private readonly url: string | null;
  private readonly token: string | null;
  private readonly fetchFn: typeof fetch;
  private nextId = 1;

  constructor(cfg: { url?: string; token?: string; fetchImpl?: typeof fetch } = {}) {
    const clean = (value?: string) => {
      const s = value?.trim() ?? '';
      return s && s !== 'replace-me' ? s : null;
    };
    this.url = clean(cfg.url);
    this.token = clean(cfg.token);
    this.fetchFn = cfg.fetchImpl ?? fetch;
  }

  get configured(): boolean {
    return Boolean(this.url && this.token);
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!READ_ONLY_TOOL_ALLOWLIST.has(name)) {
      throw new Error(`禁止调用非白名单 WeChat 工具: ${name}`);
    }
    if (!this.configured) {
      throw new Error('尚未配置 WEIXIN_MCP_URL / WEIXIN_MCP_TOKEN');
    }

    const res = await this.fetchFn(this.url!, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token!}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      throw new Error(`WeChat MCP HTTP ${res.status}`);
    }

    const envelope = parseJsonRpcEnvelope(await res.text()) as {
      error?: { message?: string };
      result?: {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content?: Array<{ type?: string; text?: string }>;
      };
    };

    if (envelope.error) {
      throw new Error(envelope.error.message ?? 'WeChat MCP RPC 错误');
    }
    if (envelope.result?.isError) {
      const errText = envelope.result.content?.[0]?.text ?? 'WeChat MCP 工具返回错误';
      throw new Error(errText.slice(0, 300));
    }
    if (envelope.result?.structuredContent) {
      return envelope.result.structuredContent;
    }
    const text = envelope.result?.content?.[0]?.text;
    if (!text) return {};
    return JSON.parse(text) as unknown;
  }

  async doctor(): Promise<WeixinDoctorResult> {
    if (!this.configured) {
      return { ok: false, checks: [], error: '未配置 WEIXIN_MCP_URL / WEIXIN_MCP_TOKEN' };
    }
    try {
      const data = (await this.callTool('wx_doctor', {})) as Record<string, unknown>;
      const checks = Array.isArray(data.checks)
        ? (data.checks as Array<Record<string, unknown>>).map((item) => ({
            name: String(item.name ?? ''),
            ok: item.ok === true,
            detail: typeof item.detail === 'string' ? item.detail : undefined,
          }))
        : [];
      const ok = checks.length > 0 && checks.every((c) => c.ok);
      return { ok, checks };
    } catch (err) {
      return {
        ok: false,
        checks: [],
        error: err instanceof Error ? err.message : 'WeChat MCP 健康检查失败',
      };
    }
  }

  async initKeys(force = true): Promise<Record<string, unknown>> {
    return (await this.callTool('wx_init', { force })) as Record<string, unknown>;
  }

  async listSessions(limit = 100): Promise<{ sessions: WeixinSessionEntry[]; meta?: { status?: string } }> {
    const data = (await this.callTool('wx_sessions', { limit })) as Record<string, unknown>;
    const rawSessions = Array.isArray(data.sessions) ? (data.sessions as Array<Record<string, unknown>>) : [];
    const sessions: WeixinSessionEntry[] = rawSessions.map((s) => ({
      username: String(s.username ?? ''),
      chat: String(s.chat ?? s.username ?? ''),
      chat_type: String(s.chat_type ?? ''),
      is_group: s.is_group === true || String(s.username ?? '').endsWith('@chatroom'),
      unread: typeof s.unread === 'number' && Number.isFinite(s.unread) ? Math.max(0, Math.trunc(s.unread)) : null,
      time: typeof s.time === 'string' ? s.time : null,
      timestamp: typeof s.timestamp === 'number' && Number.isFinite(s.timestamp) ? Math.max(0, Math.trunc(s.timestamp)) : null,
      last_msg_type: typeof s.last_msg_type === 'string' ? s.last_msg_type : null,
      last_sender: typeof s.last_sender === 'string' ? s.last_sender : null,
      summary: typeof s.summary === 'string' ? s.summary : null,
    }));
    const meta = data.meta && typeof data.meta === 'object' ? (data.meta as { status?: string }) : undefined;
    return { sessions, meta };
  }

  async getHistory(params: { chat: string; limit?: number; since?: string }): Promise<WeixinHistoryResult> {
    const args: Record<string, unknown> = { chat: params.chat, limit: params.limit ?? 80 };
    if (params.since) args.since = params.since;
    const data = (await this.callTool('wx_history', args)) as Record<string, unknown>;
    const rawMessages = Array.isArray(data.messages) ? (data.messages as Array<Record<string, unknown>>) : [];
    const messages: WeixinMessageEntry[] = rawMessages.map((m) => ({
      local_id: typeof m.local_id === 'number' && Number.isFinite(m.local_id) ? Math.trunc(m.local_id) : 0,
      sender: String(m.sender ?? '未知发送者'),
      sender_username: typeof m.sender_username === 'string' ? m.sender_username : null,
      time: String(m.time ?? ''),
      timestamp: typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) ? Math.trunc(m.timestamp) : 0,
      type: String(m.type ?? ''),
      type_id: String(m.type_id ?? ''),
      content: String(m.content ?? ''),
    }));
    const meta = data.meta && typeof data.meta === 'object'
      ? (data.meta as { status?: string; unknown_shards?: string[] })
      : undefined;
    return {
      chat: String(data.chat ?? params.chat),
      username: String(data.username ?? params.chat),
      is_group: data.is_group === true,
      messages,
      meta,
    };
  }

  async listMembers(chat: string): Promise<WeixinGroupMember[]> {
    const data = await this.callTool('wx_members', { chat });
    const rawMembers = Array.isArray(data)
      ? data
      : data && typeof data === 'object' && Array.isArray((data as { members?: unknown[] }).members)
        ? (data as { members: unknown[] }).members
        : [];
    return rawMembers
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((m) => {
        const username = String(m.username ?? '').trim();
        const contactDisplay = String(m.contact_display ?? '').trim();
        const groupNickname = String(m.group_nickname ?? '').trim();
        const rawDisplay = typeof m.display === 'string' ? m.display.trim() : '';
        const display = rawDisplay || groupNickname || contactDisplay || username;
        return {
          username,
          display,
          contact_display: contactDisplay,
          group_nickname: groupNickname,
          is_owner: m.is_owner === true,
        };
      })
      .filter((m) => m.username.length > 0);
  }
}
