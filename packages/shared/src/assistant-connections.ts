export const assistantClients = {
  muse: 'MUSE', codex: 'Codex', claude: 'Claude', 'claude-code': 'Claude Code',
  chatgpt: 'ChatGPT Web', antigravity: 'Antigravity', gemini: 'Gemini CLI',
  openclaw: 'OpenClaw', bailian: '阿里云百炼', dify: 'Dify',
} as const;
export type AssistantClientId = keyof typeof assistantClients;
export type ConnectionMode = 'off' | 'read' | 'propose';
export interface AssistantConnection {
  id: AssistantClientId;
  label: string;
  configured: boolean;
  mode: ConnectionMode;
  max_mode: Exclude<ConnectionMode,'off'>;
  auth: 'oauth' | 'bearer';
  last_seen: string | null;
  last_query: string | null;
  last_proposal: string | null;
  last_receipt: string | null;
}
export interface AssistantConnections {
  connections: AssistantConnection[];
  workflow: {configured: boolean; label: string};
  endpoint: string;
}
export interface FollowupInterpretation {
  text:string;
  outcome?:'connected'|'invited'|'rejected'|'no_answer';
  replies:{event:string;reply:import('./crm-workflow.js').InviteReply}[];
  next?:{kind:'existing'|'new'|'reschedule';title:string;due_at?:string|null};
  question?:string;
}
