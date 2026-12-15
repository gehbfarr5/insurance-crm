import {workerAvailable, requestWorkerDraft, workerStatus} from './intake-worker.js';
import {agentProvider, intakeItemInput, type AgentProvider, type AgentProviderStatus, type IntakeItemInput} from '@insurance-crm/shared';
import {z} from 'zod';

export interface IntakeModel {
  organize(text:string): Promise<{items:IntakeItemInput[]; question?:string}>;
}
export type JsonPrompt = (instructions: string, text: string) => Promise<string>;

export type ProviderId = AgentProvider;
const verified = new Set<ProviderId>();
const lastFailure = new Map<ProviderId,string>();
class ProviderResponseError extends Error {}
const providerNames:Record<ProviderId,string> = {
  deepseek:'DeepSeek', antigravity:'Antigravity CLI', custom:'自定义兼容 API', codex:'Codex CLI',
};
const workerQueryEnvelope = z.object({items:z.tuple([]), question:z.string().min(1).max(60000)}).strict();

async function queryViaWorker(id: 'antigravity' | 'codex', instructions: string, text: string) {
  // The installed CLI worker validates every response against the intake envelope.
  const example = JSON.stringify({items:[], question:JSON.stringify({kind:'clarify', question:'请补充要查询的日期范围。'})});
  const wrapped = [
    '根据下方规则生成任务结果 JSON 对象，再把它序列化为外层 question 字符串。',
    '外层只输出 items 和 question，items 固定为空数组。格式示例：' + example,
    '以下规则约束 question 字符串内的 JSON 对象：',
    instructions,
  ].join('\n');
  const raw = await requestWorkerDraft(id, wrapped, text);
  return workerQueryEnvelope.parse(JSON.parse(raw)).question;
}

export function intakeInstructions(today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date())) {
    return [
      '你整理保险顾问的写入草稿，只输出 JSON 对象 {items:[],question?:string}，无权执行任何动作。',
      '例如只记 CRM 工作备忘，正文为整理资料，输出 {"items":[{"destination":"crm_work_memo","operation":"create","body":"整理资料"}]}。不适用的字段直接省略，不填空字符串或 null。',
      '输入是待整理的原始业务文字。仅列出顾问明确指明的目的地；不明确的事项在 question 里逐项澄清，已明确的同时保留。',
      'destination 可选 crm_timeline(客户沟通)、crm_work_memo(工作备忘)、icloud_reminder(iCloud工作提醒)、icloud_calendar(工作日程与备注)、contact_fields(已绑定原联系人的详细字段)、contact_note(原联系人交流备注)、apple_note(iCloud 独立备忘录)。',
      'item 字段为 destination,operation(create/update),title,body,due_at,start,end,status,outcome,contact_fields。不要生成任何 id、版本，不推断电话号码。',
      '保留客户原话、意见和顾问判断的区别。已邀约不推导客户答应、出席、购买意向。客户参加状态只有明确指定时才进对应原事件。',
      '用原话和当次指定目的地。提醒标题按明确的人名加动作；没说时刻只填 YYYY-MM-DD；写背景及来源。没有独立任务不要添加待办或闹铃。没有真实约定不添加日历。',
      '普通工作待办没有关联人物时只用具体动作。contact_note 用 update，正文每行只写 YYYY-MM-DD 交流事实。依据原话确定事实日期，不确定时提问。保单资料和 CRM 内部字段不进联系人备注。',
      'contact_fields 的 operation 用 update；只将明确指示的变更放入 contact_fields 对象，属性 fullName、phones(完整电话号码列表)、birthday(YYYY-MM-DD)、address、company。没有明确的新值时提问。不要把字段当作备注。',
      'calendar 新约定且起止时刻与标题明确用 create，保留真实给出的活动说明，日历备注要区分活动情况、沟通事实和后续事项。原事件改期或补充备注用 update，body 可只填本次追加原文。整理已明确给的标题、正文和时间，书写已约时刻须有时区、成对给出起止。不要猜原对象或创造身份信息。',
      '通话 outcome 仅从 connected,no_answer,rejected,invited,followed_up 中选。仅明确的手机通话可用该字段。只有事实的客户口述可仅提供 body。',
      '今天是 '+today+'，时区 Asia/Shanghai。'
    ].join('\n');
}

export const modelItem = intakeItemInput.omit({id:true, target_id:true, customer_id:true, campaign_id:true, etag:true});
export function parseModelOutput(raw: string) {
  return z.object({items:z.array(modelItem).max(12), question:z.string().max(1500).optional()}).parse(JSON.parse(raw));
}

export class ChatIntakeModel implements IntakeModel {
  constructor(private readonly endpoint:string, private readonly model:string, private readonly key:string,
    private readonly request:typeof fetch=fetch) {
    const url=new URL(endpoint);
    if (url.protocol!=='https:' && !(url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) {
      throw new Error('模型端点需要 HTTPS 或本机回环地址');
    }
  }
  async complete(instructions: string, text: string) {
    const res=await this.request(this.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{authorization:'Bearer '+this.key,'content-type':'application/json'},
      body:JSON.stringify({model:this.model,messages:[{role:'system',content:instructions},{role:'user',content:text}],response_format:{type:'json_object'}})});
    if(!res.ok) throw new ProviderResponseError('模型服务返回 HTTP '+res.status+'，请核对该提供方的凭据、额度和模型名称');
    const output=z.object({choices:z.array(z.object({message:z.object({content:z.string().max(60000)})})).min(1)}).parse(await res.json());
    return output.choices[0].message.content;
  }
  async organize(text: string) {
    return parseModelOutput(await this.complete(intakeInstructions(), text));
  }
}

function apiPrompt(endpoint: string, model: string, key: string): JsonPrompt {
  const client = new ChatIntakeModel(endpoint, model, key);
  return (instructions, text) => client.complete(instructions, text);
}

function provider(id: ProviderId, forQuery = false): JsonPrompt | undefined {
  if (id === 'deepseek' && process.env.CRM_DEEPSEEK_API_KEY) {
    return apiPrompt('https://api.deepseek.com/chat/completions',
      process.env.CRM_DEEPSEEK_MODEL || 'deepseek-flash', process.env.CRM_DEEPSEEK_API_KEY);
  }
  if (id === 'custom' && process.env.CRM_MODEL_ENDPOINT && process.env.CRM_MODEL_NAME && process.env.CRM_MODEL_KEY) {
    return apiPrompt(process.env.CRM_MODEL_ENDPOINT, process.env.CRM_MODEL_NAME, process.env.CRM_MODEL_KEY);
  }
  if (workerAvailable(id)) {
    if (forQuery && (id === 'antigravity' || id === 'codex')) {
      return (instructions,text) => queryViaWorker(id,instructions,text);
    }
    return (instructions, text) => requestWorkerDraft(id, instructions, text);
  }
  return undefined;
}

export function intakeProviderStatus():AgentProviderStatus[] {
  return agentProvider.options.map(id => {
    let configured: boolean;
    try {configured = Boolean(provider(id));} catch {
      return {id, label:providerNames[id], configured:false, verified:false, reason:'模型端点配置无效'};
    }
    const worker=workerStatus(id);
    const unavailable=worker==='timeout' ? '上次任务超时，等待工作机重新连接' :
      id==='antigravity' || id==='codex' ? '模型工作机未连接' : '服务端未配置';
    return {id, label:providerNames[id], configured, worker_status:worker, verified:configured && verified.has(id),
      reason: configured ? lastFailure.get(id) : unavailable};
  });
}

// Do not silently disclose a draft to another provider when the chosen one is unavailable.
export function defaultAgentProvider(): ProviderId | undefined {
  const parsed=agentProvider.safeParse(process.env.CRM_AGENT_DEFAULT_PROVIDER ?? 'antigravity');
  return parsed.success ? parsed.data : undefined;
}

export function configuredJsonPrompt(preferred?:ProviderId): JsonPrompt | undefined {
  const id = preferred ?? defaultAgentProvider();
  return id && provider(id, true);
}

export function configuredIntakeModel(preferred?: ProviderId): IntakeModel | undefined {
  const id = preferred ?? defaultAgentProvider();
  if (!id) return undefined;
  const chosen = provider(id);
  if (!chosen) return undefined;
  return {organize: async text => {
    try {
      const result = parseModelOutput(await chosen(intakeInstructions(), text));
      verifyExplicitBody(text, result.items);
      verified.add(id);
      lastFailure.delete(id);
      return result;
    } catch (error) {
      verified.delete(id);
      lastFailure.set(id,error instanceof ProviderResponseError ? error.message : '模型没有返回符合格式的草稿');
      throw error;
    }
  }};
}

// Only a single, explicitly delimited verbatim body can bypass model typography.
export function verifyExplicitBody(text: string, items: IntakeItemInput[]) {
  if (items.length !== 1 || typeof items[0].body !== 'string') return;
  const marker = /正文原样保留[：:][ \t]*/g;
  const positions = [...text.matchAll(marker)];
  if (positions.length !== 1) return;
  const match = positions[0];
  const tail = text.slice(match.index! + match[0].length);
  if (!tail) return;
  const quote = /^(?:「([\s\S]*?)」|“([\s\S]*?)”)[。.!！]?$/u.exec(tail);
  const literal = quote ? (quote[1] ?? quote[2]) : tail;
  const body = items[0].body;
  if (body === literal) return;
  // A final stop can delimit either the instruction or the dictated sentence.
  // Restore it from the advisor's source rather than generating punctuation.
  if (body === literal.replace(/[。.!！?？]+$/u, '')) {
    items[0].body = literal;
  } else if (quote) {
    throw new ProviderResponseError('拟稿与引号内指定的正文不符，请核对原文后重新整理');
  }
}

export async function probeIntakeProvider(id: ProviderId) {
  const status = () => intakeProviderStatus().find(entry => entry.id === id)!;
  if (!status().configured) return status();
  const body = '周五整理办公用品。';
  try {
    const model = configuredIntakeModel(id)!;
    const result = await model.organize('合成连接测试。只记到 CRM 工作备忘，正文原样保留：“'+body+'”');
    if (result.items.length !== 1 || result.items[0].destination !== 'crm_work_memo' || result.items[0].body !== body) {
      verified.delete(id);
      lastFailure.set(id,'连接有响应，但合成草稿的目的地或原文不符');
    }
  } catch {
    verified.delete(id);
    if (!lastFailure.has(id)) lastFailure.set(id,'模型探测失败，请重新检查连接');
  }
  return status();
}
