import {
  todayQueryIntent,
  type TodayQueryIntent,
  type TodayQueryRequest,
  type TodayQueryResult,
} from '@insurance-crm/shared';
import { queryDesk } from './desk.js';
import type { JsonPrompt, ProviderId } from './intake-model.js';
import type { PlannerIntake } from './planner-intake.js';
import type { CrmStore } from './store.js';

const beijingDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

function addDays(day: string, days: number) {
  const value = new Date(day + 'T00:00:00Z');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function midnight(day: string) {
  return new Date(day + 'T00:00:00+08:00').toISOString();
}

export class TodayQueryModelError extends Error {
  constructor(readonly status: 502 | 503, message: string) {
    super(message);
  }
}

export function todayQueryRules(day: string) {
  return [
    '北京时间今天是 ' + day + '。日期范围首尾日期都包含，使用 YYYY-MM-DD，最多 63 天。“未来两周”从今天开始，到 ' + addDays(day, 13) + '。',
    '日程格式为 {"kind":"calendar","from":"YYYY-MM-DD","through":"YYYY-MM-DD"}。仅给实际查询的日期；地点或具体事项等额外过滤无法执行时，改为澄清。',
    '筛客格式为 {"kind":"screening","filters":{"address_query":"白云","min_age":45,"max_age":60,"call_filter":"exclude_7d"}}。',
    '筛选字段仅可用 address_query（住宅地址关键词，白云区等行政区可省略末尾的区）、gender（男或女）、min_age、max_age、min_premium、max_premium、call_filter（never_called 无电话记录、exclude_7d 排除近七天有电话记录、exclude_rejected、invited）、view（today 今天跟进、overdue 逾期跟进、priority 重点、next_week 下周联系、contacted 本周已联系、contacted_7d 近七天已联系、no_contact_30d 满三十天未回访、never_contacted 从未有效联系、orphan 孤儿单、vip_dormant 重点客户满三十天未回访）。保费单位为元。',
    'invited 表示曾邀约，含场次答复。仅查答应、出席或成交时请澄清，不能用曾邀约替代。',
    '只输出用户明确指定的筛选字段，不能自行添加、忽略或替换筛选条件。没有明确可执行条件、请求未支持的筛选或查询、或存在歧义时，必须输出 {"kind":"clarify","question":"一句中文澄清提示"}。',
    '所有字段不适用时都省略，不填 null、空字符串或额外字段。',
  ].join('\n');
}

function queryInstructions(day: string) {
  return '解释保险顾问的只读查询，只有日程查询、客户筛选和澄清三种意图。请求写入时必须澄清。输出一个 JSON 对象，绝不返回记录、身份编号或操作指令。\n'+todayQueryRules(day);
}

async function interpret(text: string, day: string, prompt: () => JsonPrompt | undefined): Promise<TodayQueryIntent> {
  const model = prompt();
  if (!model) throw new TodayQueryModelError(503, '文字查询暂未接通模型，请稍后重试。');
  try {
    return todayQueryIntent.parse(JSON.parse(await model(queryInstructions(day), text)));
  } catch {
    throw new TodayQueryModelError(502, '模型未能返回可执行的查询。可以补充日期或筛选条件后重试。');
  }
}

// Deliberately accept whole, unambiguous requests only. A missed qualifier must not silently broaden a list.
function manualQuery(text:string, day:string):TodayQueryIntent {
  const line=text.replace(/[\s，、,。…?？]/g,'').replace(/^(?:帮我)?(?:查一下|查询|查|看看|看|筛选|筛|列出)/,'');
  const dates=/^(今天|明天|后天|明后两天|本周|这周|下周|未来两周|未来14天)(?:还)?(?:有什么|有哪些|的)?(?:已约)?(?:日程安排|日程|安排)$/.exec(line);
  if(dates){
    const first=dates[1];
    const mon=(new Date(day+'T00:00:00Z').getUTCDay()+6)%7;
    const [start,end]=first==='今天'?[0,0]:first==='明天'?[1,1]:first==='后天'?[2,2]:
      first==='明后两天'?[1,2]:first==='本周'||first==='这周'?[-mon,6-mon]:
      first==='下周'?[7-mon,13-mon]:[0,13];
    return {kind:'calendar',from:addDays(day,start),through:addDays(day,end)};
  }
  if(/^近(?:7|七)天(?:没|没有|未)(?:外呼|电话记录)的?客户$/.test(line))
    return {kind:'screening',filters:{call_filter:'exclude_7d'}};
  if(/^(?:下周联系|下周要联系)(?:的?客户)?$/.test(line))return {kind:'screening',filters:{view:'next_week'}};
  if(/^(?:已联系|本周已联系)(?:的?客户)?$/.test(line))return {kind:'screening',filters:{view:'contacted'}};
  if(/^(?:已邀约|曾邀约)(?:的?客户)?$/.test(line))return {kind:'screening',filters:{call_filter:'invited'}};
  if(/^孤儿单(?:客户)?$/.test(line))return {kind:'screening',filters:{view:'orphan'}};
  const premium=/^([\u4e00-\u9fa5]{2,6}区)?(?:总)?保费(\d{1,6})万以上近(?:7|七)天(?:没|没有|未)(?:外呼|电话记录)的?客户$/.exec(line);
  if(premium)return {kind:'screening',filters:{...(premium[1]?{address_query:premium[1]}:{}),min_premium:Number(premium[2])*10000,call_filter:'exclude_7d'}};
  const agePremium=/^(\d{1,3})[-至到–](\d{1,3})岁(?:总)?保费(\d{1,6})万以上且(?:从未外呼|没有电话记录)的?客户$/.exec(line);
  if(agePremium){
    const match=todayQueryIntent.safeParse({kind:'screening',filters:{
      min_age:Number(agePremium[1]),max_age:Number(agePremium[2]),
      min_premium:Number(agePremium[3])*10000,call_filter:'never_called',
    }});
    if(match.success)return match.data;
  }
  return {kind:'clarify',question:'手动模式可以查询「未来两周的日程」或「下周联系的客户」。其他条件请打开客户筛选，或选定模型后再查询。'};
}

export async function runTodayQuery(
  request: TodayQueryRequest,
  store: CrmStore,
  planner: Pick<PlannerIntake, 'readCalendar'>,
  prompt: (preferred?:ProviderId) => JsonPrompt | undefined,
  now = new Date(),
): Promise<TodayQueryResult> {
  const day=beijingDate.format(now);
  const provider=request.provider;
  const intent=provider==='manual' ? manualQuery(request.text,day) :
    await interpret(request.text,day,()=>prompt(provider));
  return executeTodayQuery(intent,store,planner);
}

export async function executeTodayQuery(
  intent: TodayQueryIntent,
  store: CrmStore,
  planner: Pick<PlannerIntake, 'readCalendar'>,
): Promise<TodayQueryResult> {
  if (intent.kind === 'calendar') {
    const calendar = await planner.readCalendar(midnight(intent.from), midnight(addDays(intent.through, 1)));
    return { ...intent, calendar };
  }
  if (intent.kind === 'clarify') return intent;
  const result = await queryDesk(store, { ...intent.filters, limit: 5 });
  return {
    ...intent,
    items: result.items.map(({ id, name, gender, age, last_call_at }) => ({ id, name, gender, age, last_call_at })),
    total: result.total,
    selection_key: result.selection_key,
    read_at: new Date().toISOString(),
  };
}
