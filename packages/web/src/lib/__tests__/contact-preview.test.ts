import { expect, it } from 'vitest';
import { ContactPreview, previewKey, reminderSummary } from '../contact-preview.js';
import { googleReading } from '../connection-status.js';

const rows = () => ['a','b'].map(id => ({customer_id:id,approval_hash:'verified-'+id,write_gate_status:'enabled'} as const));
const keyA = previewKey('phone','姓甲',0);
const keyB = previewKey('all','姓乙',10);

it('ignores late responses even if the query changed back to a previous value', () => {
  const p = new ContactPreview();
  const old = p.start();
  const current = p.start();
  expect(p.accept(current,keyB,rows())).toBe(true);
  expect(p.accept(old,keyA,rows())).toBe(false);
  expect(p.consume(keyA,['a'])).toBeNull();
  const failed = p.start();
  expect(p.current(failed)).toBe(true);
  expect(p.consume(keyB,['a'])).toBeNull();
  expect(p.accept(old,keyA,rows())).toBe(false);
});

it('consumes a preview exactly once and only for IDs approved on its own page', () => {
  const p = new ContactPreview();
  p.accept(p.start(),keyA,rows());
  expect(p.consume(previewKey('phone','姓甲',10),['a'])).toBeNull();
  expect(p.consume(keyA,['b','c'])).toBeNull();
  expect(p.consume(keyA,['a','a'])).toBeNull();
  expect(p.consume(keyA,['b'])).toEqual({b:'verified-b'});
  expect(p.consume(keyA,['b'])).toBeNull();
  const list=rows();
  p.accept(p.start(),keyA,list);
  list.reverse();
  expect(p.consume(keyA,['b'])).toBeNull();
  p.accept(p.start(),keyA,[{...rows()[0]!,write_gate_status:'locked_preview_only'}]);
  expect(p.consume(keyA,['a'])).toBeNull();
});

it('keeps failed reminder batches and halted Google writes visible',()=>{
  const summary = reminderSummary({ok:false,pushed:0,updated:1,pulled_completed:0,errors:['未读回']});
  expect(summary).toContain('未全部完成');
  expect(summary).toContain('未读回');
  const halted = googleReading({configured:true,enabled:true,write_gates:{contacts:false,calendar:false,tasks:true},
    write_guard:{tasks:{status:'HALTED_UNKNOWN'}},live_check:{ok:true}},null,false);
  expect(halted.state).toBe('partial');
  expect(halted.detail).toContain('待办写入结果待核对');
});
