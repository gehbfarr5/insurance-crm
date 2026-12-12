import { describe, expect, it } from 'vitest';
import { familyCardIssues, normalizeFamilyCard, type FamilyCardFields } from '../family-card.js';

const sample:FamilyCardFields={name:'林样例',gender:'女',birthday:'1949-12-31',mobile:'+86 138-0000-0001',
  identity_number:['110105','19491231','002x'].join(''),address:'合成市示例村第3组1号'};
describe('family card final review',()=>{
  it('does not populate missing birthday, gender or other optional fields',()=>{
    const blank={...sample,birthday:'',gender:'未知' as const,address:''};
    expect(normalizeFamilyCard(blank)).toMatchObject({gender:'未知',birthday:'',mobile:'13800000001'});
    expect(familyCardIssues(blank)).toEqual([]);
    expect(familyCardIssues({...blank,identity_number:''})).toEqual([]);
  });
  it.each([
    [{name:'微信用户'},'姓名'],[{name:'··'},'姓名'],[{name:'林'},'姓名'],
    [{birthday:'0000-01-01',identity_number:''},'手写生日'],[{mobile:'未留'},'手机'],[{mobile:'a13800000001'},'手机'],
    [{identity_number:sample.identity_number.slice(0,-1)+'0'},'校验'],[{gender:'男'},'性别'],
    [{birthday:'1949-12-30'},'手写生日'],[{birthday:'2001-02-29'},'手写生日'],
    [{birthday:'2999-01-01'},'手写生日'],[{address:'街坊'+sample.identity_number},'常住地址'],
  ] as [Partial<FamilyCardFields>,string][])('blocks %o at human review',(change,term)=>{
    expect(familyCardIssues({...sample,...change}).join('')).toContain(term);
  });
});
