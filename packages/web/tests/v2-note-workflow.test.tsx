import type { Memo, TodayAppleNote } from '@insurance-crm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { req } from '../src/api.js';
import { filterNotes, noteItem, workNotes } from '../src/lib/note-workflow.js';
import { NoteOriginal, NotesWorkspace, readOriginal } from '../src/components/NotesWorkspace.js';

vi.mock('../src/api.js',()=>({req:vi.fn(),api:{}}));
const stamp='2026-12-12T16:30:00.000Z';
const work:Memo={id:'same',created_at:stamp,customer_id:null,title:'合成提纲',body:'会议准备',recorded_by_actor:'demo'};
const owner:Memo={...work,id:'owned',customer_id:'person-a',title:'回访',body:'合成客户 A 的资料'};
const native:TodayAppleNote={note_id:'same',title:'会议备忘',body:'会议准备',etag:'v1',folder:'Action',modified_at:stamp};
const rows=workNotes([work,owner,{...owner,id:'another',customer_id:'person-b'}],[native]);
const noop=()=>{};
describe('独立工作备忘',()=>{
  it('同源按原编号去重，跨来源的同名、同号、同正文不合并',()=>{
    const fresh={...work,created_at:'2026-12-12T19:00:00.000Z',body:'新记录'};
    const sorted=workNotes([work,fresh],[native,native]);
    expect(sorted).toHaveLength(2);
    expect(sorted[0]?.body).toBe('新记录');
    expect(sorted[1]?.source).toBe('apple');
  });
  it('按来源、客户、文件夹和正文筛选',()=>{
    expect(filterNotes(rows,'customer','','person-a').map(n=>n.id)).toEqual([owner.id]);
    expect(filterNotes(rows,'work','会议准备')).toHaveLength(1);
    expect(filterNotes(rows,'all','ACTION')[0]?.source).toBe('apple');
    expect(filterNotes(rows,'all','客户 A','person-b')).toHaveLength(1);
    expect(filterNotes(rows,'apple','会议','person-a')).toEqual([]);
  });
  it('工作与 iCloud 备忘不继承此前选中的客户，客户备忘不使用电话结果',()=>{
    expect(noteItem('work',' 标题 ','内容','person-a')).toEqual({
      title:'标题',body:'内容',destination:'crm_work_memo',operation:'create',
    });
    expect(noteItem('apple','标题','内容','person-a')).not.toHaveProperty('customer_id');
    const customer=noteItem('customer','','原话','person-a');
    expect(customer).toMatchObject({customer_id:'person-a',destination:'crm_timeline'});
    expect(customer).not.toHaveProperty('outcome');
    expect(()=>noteItem('customer','','内容')).toThrow();
    expect(()=>noteItem('apple','','内容')).toThrow();
    expect(()=>noteItem('work','','  ')).toThrow();
  });
  it('原件只使用对应编号，外部版本变化后不用旧编辑时间',async()=>{
    vi.mocked(req).mockResolvedValueOnce([{...work,id:'different'}]);
    expect(await readOriginal('crm',work.id)).toBeUndefined();
    vi.mocked(req).mockResolvedValueOnce({status:'absent',note_id:native.note_id});
    expect(await readOriginal('apple',native.note_id)).toBeUndefined();
    vi.mocked(req).mockResolvedValueOnce({...native,status:'present',etag:'v2',body:'已更新'});
    const item=await readOriginal('apple',native.note_id,rows.find(n=>n.source==='apple'));
    expect(item).toMatchObject({source:'apple',body:'已更新',timestamp:'',note:{etag:'v2'}});
    expect(req).toHaveBeenLastCalledWith('api/v1/apple-notes/same');
  });
  it('离线提示上次读取且禁止编辑，原客户入口和工作区操作可识别',()=>{
    const list=renderToStaticMarkup(<NotesWorkspace rows={rows} active readOnly={false} revision={0}
      crmReady appleReady crmStatus={null} appleStatus={null} onCustomer={noop} onOpen={noop} onIntake={noop}/>);
    for(const title of ['表格','卡片','新建备忘','搜索备忘','原客户','工作备忘','客户备忘','iCloud'])expect(list).toContain(title);
    const preview=rows.find(row=>row.source==='apple');
    const detail=renderToStaticMarkup(<NoteOriginal id="same" source="apple" preview={preview} readOnly
      onIntake={noop} onCustomer={noop}/>);
    expect(detail).toContain('离线副本');
    expect(detail).toContain('会议准备');
    expect(detail).toMatch(/disabled="">编辑/);
  });
});
