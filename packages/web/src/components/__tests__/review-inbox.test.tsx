import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ImportStagingItem, KjgxWritebackJob, SyncConflict } from '@insurance-crm/shared';
import { req } from '../../api.js';
import { channelIssues, ConflictRecord, ImportRecord, pendingImports, pendingJobs, ReviewInbox, submitReview } from '../ReviewInbox.js';

vi.mock('../../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api.js')>()),
  req: vi.fn(),
}));
const fetchJson=vi.mocked(req);
beforeEach(()=>fetchJson.mockReset());

const when='2026-12-12T03:15:00Z';
const props={onChanged:vi.fn(),onResume:vi.fn(),onCustomer:vi.fn(),onToast:vi.fn(),onSettings:vi.fn()};
const controls={busy:false,apply:vi.fn(),onCustomer:props.onCustomer,onSettings:props.onSettings};
const staged:ImportStagingItem={id:'draft-2',batch_id:'synthetic',source_kind:'excel_upload',source_ref:'crm2:row:2',
  normalized_draft:{name:'合成客户',phone:'13100000001',note:'请查看批次'},raw_payload:{unreviewed:'不展示原始数据'},
  matched_customer_id:null,match_reason:'new_candidate',validation_warnings:[],status:'pending_review',created_at:when,
  created_by_actor:'fixture',reviewed_at:null,reviewed_by:null};
const conflict:SyncConflict={id:'record',entity_id:'target',entity_type:'customer',field_name:'address',source_system:'icloud_contact',
  status:'open',base_value:'旧址',crm_value:'本地地址',remote_value:'原卡地址',remote_etag:'v2',
  resolved_at:null,resolved_by:null,created_at:when};

it('按历史条目恢复待核对类别，不复用旧的待办内容或确认操作',()=>{
  const positions=new Map([['a',{group:'conflicts' as const,record:'conflicts:record'}]]);
  const render=(entryId:string)=>renderToStaticMarkup(<ReviewInbox {...props} entryId={entryId} positions={positions} callDrafts={[]}/>);
  const back=render('a');
  expect(back).toContain('aria-pressed="true">资料冲突');
  expect(back).toContain('正在读取资料冲突');
  expect(back).not.toMatch(/核对本次操作|确认采纳原件|class="inbox-record"/);
  expect(render('b')).toContain('aria-pressed="true">全部');
  expect(fetchJson).not.toHaveBeenCalled();
});

it('shows drafts once, distinguishes outstanding receipts, and never portrays unloaded online sources as empty',()=>{
  const draft={id:'call',occurred:when,outcome:'connected',person:{id:'target',name:'合成来电'},summary:'补充纪要'} as const;
  const html=renderToStaticMarkup(<ReviewInbox {...props} callDrafts={[draft,draft,{...draft,id:'saved',verified:true},
    {...draft,id:'pending',pending:true,person:null}]}/>);
  expect(html.match(/合成来电/g)).toHaveLength(1);
  for (const text of ['继续补录','核对回执','正在读取资料冲突','正在读取导入待审','全部写入日志','待核对原件','未写入','科技个险']) {
    expect(html).toContain(text);
  }
  expect(html).not.toContain('没有待审的导入草稿');
  expect(html).not.toContain('暂无异常');
  expect(fetchJson).not.toHaveBeenCalled();
});

it('keeps paste order inside a batch, suppresses repeated and reviewed rows, and blocks a shared number',async()=>{
  const held={...staged,match_reason:'ambiguous_phone',validation_warnings:['多人共用号码']};
  const rows=pendingImports([{...staged,id:'ten',source_ref:'crm2:row:10'},held,held,{...staged,id:'old',status:'rejected'}]);
  expect(rows.map(r=>r.id)).toEqual(['draft-2','ten']);
  const html=renderToStaticMarkup(<ImportRecord row={held} {...controls}/>);
  expect(html).toContain('批次 synthetic');
  expect(html).toContain('多人共用号码');
  expect(html).not.toContain('不展示原始数据');
  expect(html).not.toContain('新建档案');
  expect(html).toContain('跳过');
  await expect(submitReview({kind:'import',row:held,action:'commit'})).rejects.toThrow('核对姓名');
  expect(fetchJson).not.toHaveBeenCalled();
});

it('renders both contact values and their baseline, leaving unsupported conflicts for manual checks',async()=>{
  const html=renderToStaticMarkup(<ConflictRecord {...controls} row={conflict}/>);
  for (const text of ['旧址','本地地址','原卡地址','保留 CRM','采纳原件']) expect(html).toContain(text);
  const unsupported={...conflict,field_name:'carddav_etag'};
  expect(renderToStaticMarkup(<ConflictRecord {...controls} row={unsupported}/>)).not.toContain('采纳原件');
  await expect(submitReview({kind:'conflict',row:unsupported,action:'take_remote'})).rejects.toThrow('核对原件');
  expect(fetchJson).not.toHaveBeenCalled();
});

it('requires status, identity and field to agree with a single explicit conflict decision',async()=>{
  const action={kind:'conflict',row:conflict,action:'keep_crm'} as const;
  const saved={...conflict,status:'resolved_keep_crm'};
  fetchJson.mockResolvedValueOnce(saved);
  await expect(submitReview(action)).resolves.toContain('未向原卡写入');
  expect(fetchJson).toHaveBeenCalledWith('api/v1/sync/conflicts/record/resolve',expect.objectContaining({
    method:'POST',body:JSON.stringify({resolution:'keep_crm'}),
  }));
  for (const change of [{field_name:'company'},{status:'resolved_take_remote'},{entity_id:'another'}]) {
    fetchJson.mockResolvedValueOnce({...saved,...change});
    await expect(submitReview(action)).rejects.toThrow('不符');
  }
});

it('accepts only a matching import decision and never resends uncertain submissions',async()=>{
  const choice={kind:'import',row:staged,action:'commit'} as const;
  const accepted={...staged,status:'committed',matched_customer_id:'target'};
  fetchJson.mockResolvedValueOnce({staging:accepted,customer:{id:'target'}});
  await expect(submitReview(choice)).resolves.toContain('建立客户档案');
  expect(fetchJson).toHaveBeenCalledWith('api/v1/staging/draft-2/commit',expect.objectContaining({method:'POST'}));
  fetchJson.mockResolvedValueOnce({staging:{...accepted,status:'merged'},customer:{id:'target'}});
  await expect(submitReview({...choice,row:{...staged,matched_customer_id:'someone-else'}})).rejects.toThrow('不符');
  fetchJson.mockRejectedValueOnce(new Error('读回超时'));
  await expect(submitReview(choice)).rejects.toThrow('读回超时');
  expect(fetchJson).toHaveBeenCalledTimes(3);
  fetchJson.mockResolvedValueOnce({...staged,status:'rejected'});
  await expect(submitReview({...choice,action:'reject'})).resolves.toContain('未修改档案');
  expect(fetchJson).toHaveBeenLastCalledWith('api/v1/staging/draft-2/reject',expect.objectContaining({method:'POST'}));
});

it('distinguishes blocked work and pending approval from completed, cancelled and ordinary queued work',()=>{
  const job=(execution_status:KjgxWritebackJob['execution_status'],approval_status:KjgxWritebackJob['approval_status']='approved')=>
    ({id:execution_status+approval_status,execution_status,approval_status,updated_at:when}) as KjgxWritebackJob;
  expect(pendingJobs([job('queued'),job('cancelled'),job('failed'),job('failed'),job('blocked_ota'),job('queued','pending_review'),
    job('succeeded'),job('queued','rejected')]).map(t=>t.execution_status)).toEqual(['failed','blocked_ota','queued']);
  expect(channelIssues({enabled:true,configured:true,write_gates:{contacts:true,tasks:true,calendar:true},
    write_guard:{tasks:{status:'HALTED_UNKNOWN',operationId:'test-001'},contacts:{status:'READY'}}})).toEqual([
      'Google 待办已停写，需按原编号核对 · test-001',
    ]);
});
