import { createHash,randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  AgentConfirmSchema,AgentPreviewSchema,AgentRejectSchema,AgentToolSchemas,
  type AgentProposal,type AgentStatus,type AgentTool,type AgentToolResults,
} from '@insurance-crm/shared';
import type { CrmStore } from './store.js';
import { ConflictError,ValidationError } from './store-errors.js';
import { AgentCustomers, identityMark } from './agent-customers.js';
import { AgentJournal, type AgentScope, type ProposalRecord } from './agent-journal.js';
import { executePlan, inspectPlan, validPlan } from './agent-plan.js';

export type { AgentScope } from './agent-journal.js';
export class AgentForbiddenError extends Error {
  readonly code='FORBIDDEN';
  constructor(){super('仅限接收建议的顾问处理');}
}
const identifier=z.string().uuid();
function human(s:AgentScope) {if(s.external)throw new AgentForbiddenError();}
function mutable(p:Pick<AgentProposal,'status'>) {return ['pending','ready','needs_input'].includes(p.status);}
function expired(p:Pick<AgentProposal,'status'|'expires_at'>) {
  return mutable(p) && Date.parse(p.expires_at)<=Date.now();
}
function current(p:AgentProposal):AgentProposal {
  return expired(p)?
    {...p,status:'expired',message:'建议已失效，请重新核对客户。'} : p;
}
function status(row:AgentProposal):AgentStatus {
  const {proposal_id,status,message,results}=current(row);
  // No plan text, CRM profile, advisor edits, or rejection rationale crosses the connection.
  return {proposal_id,status,message,results:results.map(({kind,status,message})=>({kind,status,message}))};
}
function checkRevision(p:AgentProposal,revision:number) {
  if(p.revision!==revision)throw new ConflictError('建议版本已变化，请核对最新预览。');
}
// Instances bound to one demo store share the same inbox, claims and selections.
// The weak key lets the whole workspace be reclaimed when its store is closed.
const memoryJournals=new WeakMap<CrmStore,AgentJournal>();

export class AgentService {
  private readonly journal:AgentJournal;
  private readonly customers:AgentCustomers;
  constructor(private readonly store:CrmStore,pool?:Pool) {
    this.journal=pool ? new AgentJournal(pool) : memoryJournals.get(store)??new AgentJournal();
    if(!pool)memoryJournals.set(store,this.journal);
    this.customers=new AgentCustomers(store,this.journal);
  }

  async call<K extends AgentTool>(s:AgentScope,name:K,args:unknown):Promise<AgentToolResults[K]>;
  async call(s:AgentScope,name:string,args:unknown):Promise<AgentToolResults[AgentTool]>;
  async call(s:AgentScope,name:string,args:unknown):Promise<AgentToolResults[AgentTool]> {
    switch(name) {
      case 'find_customers':return this.customers.find(s,AgentToolSchemas.find_customers.parse(args));
      case 'customer_brief':{
        const {selection_id}=AgentToolSchemas.customer_brief.parse(args);
        const {detail,selection}=await this.customers.selected(s,selection_id);
        return this.customers.brief(s,detail,await this.store.listCampaigns(),selection);
      }
      case 'open_followups':return this.customers.open(s,AgentToolSchemas.open_followups.parse(args));
      case 'propose_followup':return this.propose(s,AgentToolSchemas.propose_followup.parse(args));
      case 'proposal_status':{
        const {proposal_id}=AgentToolSchemas.proposal_status.parse(args);
        return status((await this.journal.get(s,proposal_id)).data.proposal);
      }
      default:throw new ValidationError('未识别的助手操作');
    }
  }

  private async propose(s:AgentScope,input:z.infer<typeof AgentToolSchemas.propose_followup>):Promise<AgentStatus> {
    const {selection_id,request_id,...plan}=input;
    const requestId=request_id.toLowerCase();
    const hash=createHash('sha256').update(JSON.stringify({selection_id,plan})).digest('hex');
    const replay=async(r:ProposalRecord)=>{
      // An exact retry only reads the receipt, even after the selection expired.
      // Reopening the UI issues a new selection. Verify its owner and customer
      // against the immutable original, never the advisor's later edits.
      if(r.hash!==hash && (!isDeepStrictEqual(r.proposal.original,plan) ||
        (await this.customers.selected(s,selection_id)).selection.customer_id!==r.proposal.customer_id)){
        throw new ConflictError('同一请求编号已用于不同的建议，请核对原件。');
      }
      return status(r.proposal);
    };
    const prior=await this.journal.prior(s,requestId);
    if(prior)return replay(prior);
    const {detail,selection}=await this.customers.selected(s,selection_id);
    const events=plan.members?.length ? await this.store.listCampaigns() : [];
    validPlan(plan,detail,events,s.external);
    const proposal:AgentProposal={
      proposal_id:randomUUID(),connection:s.connection,customer_id:detail.customer.id,customer_name:detail.customer.name,
      created_at:new Date().toISOString(),expires_at:new Date(Date.now()+7*86400000).toISOString(),
      revision:1,status:'pending',message:'已送交顾问，尚未保存。请在保顾待核对中查看。',results:[],original:plan,plan,
    };
    return replay(await this.journal.create(s,{
      proposal,external:s.external,advisor:s.advisor,grant:s.grant,request_id:requestId,hash,identity:selection.identity_mark,changes:[],
    }));
  }

  async list(s:AgentScope):Promise<AgentProposal[]> {
    human(s);
    return (await this.journal.list(s)).map(current);
  }

  async pendingCount(s:AgentScope) {
    human(s);
    const by_source={internal:0,external:0};
    for(const row of await this.journal.proposalStates(s)){
      if(expired(row) || ['verified','rejected','expired'].includes(row.status))continue;
      by_source[row.external?'external':'internal']++;
    }
    return {count:by_source.internal+by_source.external,by_source};
  }

  async preview(s:AgentScope,id:string,body:unknown={}):Promise<AgentProposal> {
    human(s);
    const input=AgentPreviewSchema.parse(body);
    const row=await this.journal.get(s,identifier.parse(id));
    const r=row.data,p=current(r.proposal);
    if(!mutable(p)){
      if('edit' in input)throw new ConflictError('建议已处理或失效，不能继续编辑。');
      return p;
    }
    if('edit' in input){
      checkRevision(p,input.revision);
      if(!isDeepStrictEqual(p.plan,input.edit)){
        r.changes.push({at:new Date().toISOString(),revision:p.revision,plan:p.plan});
        p.plan=input.edit;
      }
    }
    const detail=await this.customers.detail(s,p.customer_id);
    const events=await this.store.listCampaigns();
    const review=identityMark(detail.customer)===r.identity ? await inspectPlan(this.store,p.plan,detail,events) :
      {message:'客户资料已变更，请拒绝旧建议，重新选择客户。'};
    const state=review.snapshot?'ready':'needs_input';
    const changed='edit' in input || state!==p.status || !isDeepStrictEqual(r.snapshot,review.snapshot);
    if(changed){
      p.revision++;
      p.status=state;
      p.message=review.message;
      r.snapshot=review.snapshot;
      await this.journal.save(row);
    }
    // Source records are live reads, not copies persisted with the proposal.
    return {...p,message:review.message,brief:await this.customers.brief(s,detail,events),candidates:review.candidates};
  }

  async reject(s:AgentScope,id:string,body:unknown):Promise<AgentProposal>{
    human(s);
    const input=AgentRejectSchema.parse(body);
    const row=await this.journal.get(s,identifier.parse(id));
    const p=current(row.data.proposal);
    checkRevision(p,input.revision);
    if(p.status==='rejected')return p;
    if(!mutable(p))throw new ConflictError('已提交或失效的建议不能拒绝。');
    row.data.rejected={at:new Date().toISOString(),reason:input.reason};
    p.status='rejected';p.message='顾问已拒绝建议，未修改业务记录。';
    await this.journal.save(row);
    return p;
  }

  async confirm(s:AgentScope,id:string,body:unknown):Promise<AgentProposal>{
    human(s);
    const input=AgentConfirmSchema.parse(body);
    const {data}=await this.journal.get(s,identifier.parse(id));
    checkRevision(data.proposal,input.revision);
    if(data.proposal.status==='verified')return data.proposal;
    return this.journal.withCustomerClaim(data.proposal.customer_id,()=>this.confirmClaimed(s,id,input.revision));
  }

  private async confirmClaimed(s:AgentScope,id:string,revision:number):Promise<AgentProposal>{
    const row=await this.journal.get(s,id);
    const r=row.data,p=current(r.proposal);
    checkRevision(p,revision);
    if(p.status==='verified')return p;
    if(!r.snapshot || (!r.execution && p.status!=='ready'))throw new ConflictError('请核对最新预览后再确认。');
    const detail=await this.customers.detail(s,p.customer_id);
    if(identityMark(detail.customer)!==r.identity)throw new ConflictError('客户资料已变化，请重新核对。');
    if(!r.execution) {
      const events=p.plan.members?.length ? await this.store.listCampaigns() : [];
      const check=await inspectPlan(this.store,p.plan,detail,events);
      if(!isDeepStrictEqual(check.snapshot,r.snapshot))throw new ConflictError('原通话、场次或待办已变化，请重新预览。');
      // Commit all request IDs before calling the existing store. No open DB
      // transaction spans those calls, including when a pool has one connection.
      r.execution={primary:randomUUID(),task:randomUUID(),annotation:randomUUID()};
      p.status='needs_review';p.message='已确认，正在核对原编号。';
      await this.journal.save(row);
      row.generation++;
    }
    p.results=await executePlan(this.store,r);
    const complete=p.results.every(item=>item.status==='verified');
    p.status=complete?'verified':p.results.some(item=>item.status==='verified')?'partial':'needs_review';
    p.message=complete?'顾问已确认，所选记录已核实。':p.status==='partial'?'仅部分记录已核实，请核对其余结果。':'保存结果尚未核实，请在保顾按原编号核对。';
    await this.journal.save(row);
    return p;
  }
}
