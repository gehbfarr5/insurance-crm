import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import {CardCheck, CardFields, reviewDraft} from '../FamilyCardIntake.js';
import {familyCardIssues, type FamilyCardFields} from '@insurance-crm/shared';
import {NewCustomer} from '../NewCustomer.js';

it('keeps manual entry as the default and does not start a photo picker when the dialog opens',()=>{
  const html=renderToStaticMarkup(<NewCustomer onClose={vi.fn()} onOpen={vi.fn()} onSaved={vi.fn()}/>);
  expect(html).toContain('aria-pressed="true">手动填写');
  expect(html).toContain('家庭卡识别');
  expect(html).toContain('顾问备注');
  expect(html).not.toContain('type="file"');
});

it('shows six review inputs and leaves an unmarked gender and handwritten birthday blank even with an ID',()=>{
  const html=renderToStaticMarkup(<CardFields locked={false} change={vi.fn()} fields={{
    name:'合成客户',mobile:'13800000000',gender:'未知',identity_number:'11010519491231002X',birthday:'',address:'示例村',
  }}/>);
  expect(html.match(/<label>/g)).toHaveLength(6);
  expect(html).toContain('未确定');
  expect(html).not.toContain('1949-12-31');
  expect(html).toContain('value=""');
  expect(html).not.toContain('type="submit"');
});

it('shows only masked matches with no confirmation override even on inconsistent duplicate responses',()=>{
  const html=renderToStaticMarkup(<CardCheck preview={{
    duplicates:[{id:'existing-id',name:'合成客户',phone_tail:'0123'}],review_id:'should-not-use',
  }} confirmed={false} locked={false} onConfirm={vi.fn()} onOpen={vi.fn()}/>);
  expect(html).toContain('尾号 0123');
  expect(html).toContain('查看原档');
  expect(html).not.toMatch(/existing-id|should-not-use|checkbox/);
});

it('requires an explicit unchecked confirmation for new drafts, and keeps the submitted receipt locked',()=>{
  const render=(locked:boolean)=>renderToStaticMarkup(<CardCheck preview={{duplicates:[],review_id:'review'}}
    confirmed={locked} locked={locked} onConfirm={vi.fn()} onOpen={vi.fn()}/>);
  expect(render(false)).toContain('仅为主客户');
  expect(render(false)).toContain('type="checkbox"');
  expect(render(false)).not.toContain('checked=""');
  expect(render(true)).toContain('disabled=""');
});

it('does not retain old field errors as permanent OCR warnings after a correction',()=>{
  const fields:FamilyCardFields={name:'合成客户',mobile:'',gender:'未知',identity_number:'',birthday:'',address:''};
  const issues=familyCardIssues(fields);
  expect(issues.length).toBeGreaterThan(0);
  const caution='姓名有字迹识别不清，请核对。';
  const draft=reviewDraft({draft_id:'card',fields,warnings:[caution,...issues,caution]});
  expect(draft.warnings).toEqual([caution]);
  expect(familyCardIssues({...draft.fields,mobile:'13800000000'})).toEqual([]);
});
