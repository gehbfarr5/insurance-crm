import {
  todayQueryIntent,
  type TodayQueryIntent,
  type TodayQueryRequest,
  type TodayQueryResult,
} from '@insurance-crm/shared';
import { queryDesk } from './desk.js';
import type { JsonPrompt } from './intake-model.js';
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

function queryInstructions(day: string) {
  return [
    '解释保险顾问的只读查询，只有日程查询、客户筛选和澄清三种意图。输出一个 JSON 对象，绝不返回记录、身份编号或操作指令。',
    '北京时间今天是 ' + day + '。日期范围首尾日期都包含，使用 YYYY-MM-DD，最多 63 天。“未来两周”从今天开始，到 ' + addDays(day, 13) + '。',
    '日程格式为 {"kind":"calendar","from":"YYYY-MM-DD","through":"YYYY-MM-DD"}。仅给实际查询的日期；地点或具体事项等额外过滤无法执行时，改为澄清。',
    '筛客格式为 {"kind":"screening","filters":{"address_query":"白云","min_age":45,"max_age":60,"call_filter":"exclude_7d"}}。',
    '筛选字段仅可用 address_query（住宅地址关键词，白云区等行政区可省略末尾的区）、gender（男或女）、min_age、max_age、min_premium、max_premium、call_filter（never_called、exclude_7d、exclude_rejected、invited）。保费单位为元。',
    '只输出用户明确指定的筛选字段，不能自行添加、忽略或替换筛选条件。没有明确可执行条件、请求写入、请求未支持的筛选或查询、或存在歧义时，必须输出 {"kind":"clarify","question":"一句中文澄清提示"}。',
    '所有字段不适用时都省略，不填 null、空字符串或额外字段。',
  ].join('\n');
}

async function interpret(text: string, day: string, prompt: () => JsonPrompt | undefined): Promise<TodayQueryIntent> {
  const model = prompt();
  if (!model) throw new TodayQueryModelError(503, '文字查询暂未接通模型。可以点下方示例查询真实记录。');
  try {
    return todayQueryIntent.parse(JSON.parse(await model(queryInstructions(day), text)));
  } catch {
    throw new TodayQueryModelError(502, '模型未能返回可执行的查询。可以补充日期或筛选条件后重试。');
  }
}

export async function runTodayQuery(
  request: TodayQueryRequest,
  store: CrmStore,
  planner: Pick<PlannerIntake, 'readCalendar'>,
  prompt: () => JsonPrompt | undefined,
  now = new Date(),
): Promise<TodayQueryResult> {
  const day = beijingDate.format(now);
  let intent: TodayQueryIntent;
  if ('text' in request) {
    intent = await interpret(request.text, day, prompt);
  } else if (request.preset === 'agenda_next_two_weeks') {
    intent = { kind: 'calendar', from: day, through: addDays(day, 13) };
  } else {
    intent = { kind: 'screening', filters: { address_query: '白云' } };
  }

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
