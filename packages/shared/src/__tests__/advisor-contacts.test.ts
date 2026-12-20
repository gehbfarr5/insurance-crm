import { describe, expect, it } from 'vitest';
import { ageFromBirthday, ageLabel, birthdayIssue, conflictsWithPreference, isWechatTask, isFutureCall, phoneRestriction, wechatTitle } from '../desk.js';
import { normalizePhone, phoneKind } from '../dedup.js';

describe('日常维护口径',()=>{
  it('仅微信与暂停所有联系分开处理，不把核对号码误作要求拨号',()=>{
    const wechat = '客户仅微信联系，已暂停电话';
    const all = '客户已要求暂停联系';
    const other = {action_type:'other'};
    expect(conflictsWithPreference({...other,title:'核实电话号码'},wechat)).toBe(false);
    expect(conflictsWithPreference({...other,title:'明天回电确认'},wechat)).toBe(true);
    expect(conflictsWithPreference({...other,title:'微信跟进 · 补齐材料'},wechat)).toBe(false);
    expect(conflictsWithPreference({...other,title:'微信跟进 · 补齐材料'},all)).toBe(true);
    expect(conflictsWithPreference({action_type:'call',title:'核实资料'},all)).toBe(true);
    expect(isWechatTask({...other,title:'微信跟进记录复查'})).toBe(false);
    expect(wechatTitle('微信跟进记录复查')).toBe('微信跟进 · 微信跟进记录复查');
  });
  it.each([
    ['138 0000-1234','13800001234','mobile'], ['+86 138-0000-1234','13800001234','mobile'],
    ['008613800001234','13800001234','mobile'],['１３８ ００００ １２３４','13800001234','mobile'],
    ['（021）6123-4567','02161234567','landline'], ['+86 21 6123 4567','02161234567','landline'],
    ['0086 755 2345 6789','075523456789','landline'],['010 6600 1234','01066001234','landline'],
    ['61234567','61234567','landline'],['','','missing'],
  ])('识别 %s 并统一存储和查找',(input,number,kind)=>{
    expect(normalizePhone(input)).toBe(number);
    expect(phoneKind(input)).toBe(kind);
    expect(phoneRestriction({status:'active',tags:[],primary_phone:input})===null).toBe(!!number);
  });
  it.each(['123','0000000','10000000000','1380000123a4','13800001234转5','13800001234##','+86123','+8600000000','86(123)','(02161234567','---'])(
    '不把 %s 当作可拨号电话',raw=>expect(phoneKind(raw)).toBe('invalid'));
  it('北京时间日界线、手填估龄和闰日',()=>{
    const before=new Date('2026-12-16T15:59:59Z'), today=new Date(+before+1000);
    expect(ageFromBirthday('1983-12-17',34,before)).toBe(42);
    expect(ageFromBirthday('1983-12-17',34,today)).toBe(43);
    expect(ageLabel({birthday:'1983-12-17',age_override:34},today)).toBe('43 周岁（按生日）');
    expect(ageLabel({birthday:null,age_override:34},today)).toContain('手填估龄');
    expect(ageFromBirthday('2000-02-29',70,new Date('2026-02-28T12:00:00+08:00'))).toBe(25);
    expect(ageFromBirthday('2000-02-29',70,new Date('2026-03-01T00:00:00+08:00'))).toBe(26);
    expect(birthdayIssue('2026-12-17',before)).toContain('晚于');
    expect(birthdayIssue('2026-12-17',today)).toBeNull();
    expect(birthdayIssue('2026-02-29',today)).toContain('真实日期');
  });
  it('允许两分钟时钟差，使用时间点而非字符串比较',()=>{
    const now=new Date('2026-12-17T13:00:00+08:00');
    expect(isFutureCall('2026-12-16T21:02:00-08:00',now)).toBe(false);
    expect(isFutureCall('2026-12-17T05:02:00.001Z',now)).toBe(true);
    expect(isFutureCall('2026-12-18T13:00:00+08:00',now)).toBe(true);
  });
  it('电话偏好优先于号段，禁止联系强于仅微信',()=>{
    const person={status:'active',primary_phone:'13800001234'};
    expect(phoneRestriction({...person,tags:['仅微信']})).toContain('仅微信');
    expect(phoneRestriction({...person,tags:['暂停电话']})).toContain('暂停电话');
    expect(phoneRestriction({...person,tags:['仅微信','禁止联系']})).toBe('客户已要求暂停联系');
    expect(wechatTitle('回电 · 核对资料')).toBe('微信跟进 · 核对资料');
    expect(wechatTitle(wechatTitle('回电'))).toBe('微信跟进');
  });
});
