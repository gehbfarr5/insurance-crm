import ICAL from 'ical.js';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { CalendarEntry, EventBinding, IntakeItem } from '@insurance-crm/shared';
import { ConflictError, ValidationError } from './store.js';

const namespaces = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"';
const parser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: true, parseTagValue: false, trimValues: false,
  isArray: (name: string) => name === 'response' || name === 'propstat' });
type Props = Record<string, unknown>;
type DavResponse = { href: string; propstat?: Array<{status: string; prop: Props}>; status?: string };
function props(row: DavResponse): Props {
  return Object.assign({}, ...((row.propstat || []).filter(p => /\s200\b/.test(p.status)).map(p => p.prop)));
}
function appleUrl(value: string, base: string) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || !/(^|\.)icloud\.com$/i.test(url.hostname) || url.username || url.password || url.port || url.search || url.hash) {
    throw new ValidationError('Apple 日历返回的对象地址无法核对');
  }
  return url.href;
}
const utcStamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
type IcalTime = InstanceType<typeof ICAL.Time>;
function serializeTime(time: IcalTime) {
  if (time.isDate) return time.toString();
  if (time.zone.tzid === 'floating') return new Date(time.toString() + '+08:00').toISOString();
  return time.toJSDate().toISOString();
}
function parseEvent(source: string) {
  const cal = new ICAL.Component(ICAL.parse(source));
  if (cal.name !== 'vcalendar') throw new ValidationError('iCloud 返回的日历格式无法识别');
  return cal;
}
function entries(cal: InstanceType<typeof ICAL.Component>, href: string, collection: string, etag: string | null): CalendarEntry[] {
  return cal.getAllSubcomponents('vevent').map(component => {
    const event = new ICAL.Event(component);
    if (!event.uid || !event.startDate) throw new ValidationError('iCloud 日程缺少身份或开始时间');
    const rid = event.recurrenceId ? serializeTime(event.recurrenceId) : undefined;
    return { id: href, calendar_id: collection, uid: event.uid, etag, title: event.summary ?? '', description: event.description ?? '',
      location: event.location ?? '', start: serializeTime(event.startDate), end: serializeTime(event.endDate),
      all_day: event.startDate.isDate, status: String(component.getFirstPropertyValue('status') ?? 'CONFIRMED').toLowerCase(),
      recurrence_id: rid, editable: Boolean(etag && !rid && !event.isRecurring() && !event.startDate.isDate) };
  });
}

export interface WorkCalendar {
  list(from: string, to: string): Promise<CalendarEntry[]>;
  get(id: string): Promise<CalendarEntry>;
  resolveBinding?(binding:EventBinding,originalStart:string):Promise<CalendarEntry>;
  update(item: IntakeItem, dispatch?:()=>void): Promise<CalendarEntry>;
  // Existing read/update-only adapters may still be used with creation disabled.
  createTarget?(itemId:string):Promise<string>;
  create?(item:IntakeItem,dispatch?:()=>void):Promise<CalendarEntry>;
}

export class AppleWorkCalendar implements WorkCalendar {
  private collection: string | null = null;
  private readonly auth: string;
  constructor(email: string, password: string, private readonly request: typeof fetch = fetch) {
    this.auth = 'Basic ' + Buffer.from(email + ':' + password).toString('base64');
  }
  private async dav(url: string, method: string, headers: Record<string,string>, body?: string) {
    let address = appleUrl(url, 'https://caldav.icloud.com/');
    for (let redirect = 0; redirect < 4; redirect++) {
      const res = await this.request(address, {method, body, headers:{authorization:this.auth,...headers}, redirect:'manual',signal:AbortSignal.timeout(12000)});
      if ([301,302,307,308].includes(res.status) && res.headers.has('location')) {
        address = appleUrl(res.headers.get('location')!, address);
        continue;
      }
      if (res.status === 412 && method==='PUT') throw new ConflictError('日历版本已变，请重新预览');
      if (!res.ok) throw new Error('iCloud 日历 HTTP ' + res.status);
      return {res,address};
    }
    throw new Error('iCloud 日历重定向未完成');
  }
  private async xml(address: string, method: string, depth: string, body: string) {
    const result = await this.dav(address,method,{'content-type':'application/xml; charset=utf-8',depth},body);
    const raw = await result.res.text();
    if (XMLValidator.validate(raw) !== true) throw new Error('iCloud 日历响应不完整');
    const parsed = parser.parse(raw) as {multistatus?: {response?: DavResponse[]} | string};
    if (parsed.multistatus === undefined) throw new Error('iCloud 日历响应缺少 multistatus');
    const rows = typeof parsed.multistatus === 'object' ? parsed.multistatus.response ?? [] : [];
    return {rows, address: result.address};
  }
  private async findCollection() {
    if (this.collection) return this.collection;
    let address = 'https://caldav.icloud.com/';
    for (const [tag, name] of [['d:current-user-principal','current-user-principal'],['c:calendar-home-set','calendar-home-set']]) {
      const result = await this.xml(address,'PROPFIND','0','<d:propfind '+namespaces+'><d:prop><'+tag+'/></d:prop></d:propfind>');
      const href = (result.rows[0] && props(result.rows[0])[name] as {href?: string} | undefined)?.href;
      if (!href) throw new Error('iCloud 工作日历发现不完整');
      address = appleUrl(href,result.address);
    }
    const result = await this.xml(address,'PROPFIND','1','<d:propfind '+namespaces+'><d:prop><d:resourcetype/><d:displayname/></d:prop></d:propfind>');
    const matches = result.rows.filter(row => {
      const p = props(row);
      return p.displayname === '工作' && p.resourcetype && Object.hasOwn(p.resourcetype,'calendar');
    });
    if (matches.length !== 1) throw new Error('未能唯一定位 iCloud「工作」日历');
    this.collection = appleUrl(matches[0].href,result.address).replace(/\/?$/, '/');
    return this.collection;
  }
  async list(from: string,to: string) {
    const collection = await this.findCollection();
    const bounds = 'start="'+utcStamp(from)+'" end="'+utcStamp(to)+'"';
    const body = '<c:calendar-query '+namespaces+'><d:prop><d:getetag/><c:calendar-data><c:expand '+bounds+'/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range '+bounds+'/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>';
    const {rows} = await this.xml(collection,'REPORT','1',body);
    const found = rows.flatMap(row => {
      const p = props(row), data = p['calendar-data'];
      if (typeof data !== 'string') throw new Error('日历读取不完整，暂时不能判断空档');
      const cal = parseEvent(data);
      if (cal.getAllSubcomponents('vevent').some(c => new ICAL.Event(c).isRecurring())) {
        throw new Error('日历未展开全部重复场次，暂时不能判断空档');
      }
      return entries(cal,appleUrl(row.href,collection),collection,typeof p.getetag === 'string' ? p.getetag : null);
    });
    return found.sort((a,b)=>a.start.localeCompare(b.start));
  }
  private async original(href: string) {
    const collection = await this.findCollection();
    const target = appleUrl(href, collection);
    if (!target.startsWith(collection) || !target.slice(collection.length) || target.slice(collection.length).includes('/')) throw new ValidationError('日程不属于原工作日历');
    const {res} = await this.dav(target,'GET',{'accept':'text/calendar'});
    const cal = parseEvent(await res.text());
    const items = entries(cal,target,collection,res.headers.get('etag'));
    if (items.length !== 1 || !items[0].editable) throw new ValidationError('此场次为全天、重复事件或缺少独立版本，须在原日历处理');
    return {item:items[0],cal,target};
  }
  async get(id: string) { return (await this.original(id)).item; }
  async resolveBinding(binding:EventBinding,originalStart:string) {
    const collection=await this.findCollection();
    if (binding.recurrence_id || binding.calendar_id!==collection || !binding.event_uid) {
      throw new ValidationError('原活动须绑定到工作日历的单一场次');
    }
    const at=Date.parse(originalStart);
    if (!Number.isFinite(at)) throw new ValidationError('原活动缺少已核对的开始时间，请重新关联工作日历场次');
    // Apple CalDAV accepts time-range REPORT; it returns 412 for UID prop-filter queries.
    // Only the stored UID, never another event at a similar time, establishes identity.
    const bounds='start="'+utcStamp(new Date(at-1000).toISOString())+'" end="'+utcStamp(new Date(at+1000).toISOString())+'"';
    const body='<c:calendar-query '+namespaces+'><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter>'+
      '<c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range '+bounds+'/>'+
      '</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>';
    const {rows}=await this.xml(collection,'REPORT','1',body);
    const matches=rows.flatMap(row=>{
      const p=props(row), data=p['calendar-data'];
      if (typeof data!=='string') throw new Error('工作日历未返回可核对的原场次');
      return entries(parseEvent(data),appleUrl(row.href,collection),collection,typeof p.getetag==='string'?p.getetag:null)
        .filter(entry=>entry.uid===binding.event_uid);
    });
    if (matches.length!==1 || !matches[0].editable) throw new ValidationError('未找到唯一可改期或取消的原日程');
    const original=await this.get(matches[0].id);
    if (original.uid!==binding.event_uid) throw new ConflictError('原场次编号已变化');
    return original;
  }
  async createTarget(itemId:string) {
    if (!/^[a-f0-9-]{36}$/i.test(itemId)) throw new ValidationError('日历新建编号无效');
    return new URL('crm-' + itemId + '.ics',await this.findCollection()).href;
  }
  async create(input:IntakeItem, dispatch?:()=>void) {
    const href=await this.createTarget(input.id);
    if (href!==input.target_id || !input.start || !input.end || !input.title?.trim()) {
      throw new ValidationError('新建日程的目标、标题或起止时间未核对');
    }
    const cal=new ICAL.Component('vcalendar');
    cal.addPropertyWithValue('version','2.0');
    cal.addPropertyWithValue('prodid','-//Insurance CRM//Work Calendar//ZH');
    const component=new ICAL.Component('vevent'), event=new ICAL.Event(component);
    event.uid='crm-'+input.id;
    event.summary=input.title;
    event.description=input.body??'';
    event.startDate=ICAL.Time.fromJSDate(new Date(input.start),true);
    event.endDate=ICAL.Time.fromJSDate(new Date(input.end),true);
    component.addPropertyWithValue('dtstamp',ICAL.Time.fromJSDate(new Date(),true));
    cal.addSubcomponent(component);
    dispatch?.();
    try {
      await this.dav(href,'PUT',{'content-type':'text/calendar; charset=utf-8','if-none-match':'*'},cal.toString());
    } catch (error) {
      // A restarted creator may meet its own already-created resource. Its UID and content must match exactly.
      if (!(error instanceof ConflictError)) throw error;
      const prior=await this.get(href);
      if (createdEventMatches(input,prior)) return prior;
      throw error;
    }
    const original=await this.get(href);
    if (!createdEventMatches(input,original)) throw new ValidationError('原编号日程的新建结果待核对');
    return original;
  }
  async update(input: IntakeItem, dispatch?:()=>void) {
    if (!input.target_id || !input.etag) throw new ValidationError('须指定原日程与版本');
    const {item,cal,target} = await this.original(input.target_id);
    if (item.etag !== input.etag || (input.calendar_uid && input.calendar_uid!==item.uid)) throw new ConflictError('日历已变化，请重新预览');
    const event = new ICAL.Event(cal.getFirstSubcomponent('vevent')!);
    if (input.title !== undefined) event.summary = input.title;
    if (input.body !== undefined) event.description = input.body;
    if (input.start && input.end) {
      event.startDate = ICAL.Time.fromJSDate(new Date(input.start),true);
      event.endDate = ICAL.Time.fromJSDate(new Date(input.end),true);
    }
    if (input.status === 'cancelled') event.component.updatePropertyWithValue('status','CANCELLED');
    event.component.updatePropertyWithValue('dtstamp',ICAL.Time.fromJSDate(new Date(),true));
    dispatch?.();
    await this.dav(target,'PUT',{'content-type':'text/calendar; charset=utf-8','if-match':input.etag},cal.toString());
    const verified = await this.get(target);
    if (verified.uid !== item.uid || (!input.start && Date.parse(verified.start)!==Date.parse(item.start)) ||
      (!input.end && Date.parse(verified.end)!==Date.parse(item.end)) || (!input.status && verified.status!==item.status) || (input.title !== undefined && verified.title !== input.title) ||
      (input.body !== undefined && verified.description !== input.body) ||
      (input.status === 'cancelled' && verified.status !== 'cancelled') ||
      (input.start && Date.parse(verified.start) !== Date.parse(input.start)) ||
      (input.end && Date.parse(verified.end) !== Date.parse(input.end))) throw new Error('日历写后读回不一致');
    return verified;
  }
}

export function createdEventMatches(item:IntakeItem,event:CalendarEntry) {
  return event.id===item.target_id && event.uid==='crm-'+item.id && event.title===item.title &&
    event.description===(item.body??'') && event.status!=='cancelled' &&
    Date.parse(event.start)===Date.parse(item.start!) && Date.parse(event.end)===Date.parse(item.end!);
}
