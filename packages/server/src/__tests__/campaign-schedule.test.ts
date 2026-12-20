import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';

const databaseUrl=process.env.CRM_WORKFLOW_TEST_DATABASE;
const actor={actorType:'human',actorId:'human_review',crmOnly:true} as const;
const days=(n:number)=>new Date(Date.now()+n*86400_000).toISOString();
const stores=databaseUrl?['memory','postgres'] as const:['memory'] as const;

describe.each(stores)('campaign schedule %s',storage=>{
  let h:Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async()=>{h=await buildApp({storage,databaseUrl,authMode:'dev',remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0})});
  afterAll(async()=>{await h?.close()});
  async function person() {
    const saved=await h.store.createCustomer({name:'合成场次'+randomUUID(), primary_phone: '135'+String(Math.floor(Math.random()*1e8)).padStart(8,'0'),source_type:'manual'},actor);
    if(!saved.created)throw new Error('test customer not created');
    return saved.customer.id;
  }
  const session=(event_date:string|null)=>h.store.createCampaign({name:'隔离场次',event_date,request_id:randomUUID()},actor);
  const roster=async(id:string)=>(await h.store.listCampaigns()).find(c=>c.id===id)!.members;
  const join=(id:string,c:string)=>h.store.updateCampaignMember(id,c,{stage:'screened_in'},actor);

  it('blocks future and unscheduled facts at both write endpoints with no side effects',async()=>{
    for(const date of [days(9),null]){
      const c=await person(), event=await session(date), member=await join(event.id,c);
      const path='/api/v1/campaigns/'+event.id+'/members/'+c;
      for(const outcome of ['attended','not_attended']){
        const result=await h.app.inject({method:'PUT',url:path+'/attendance',
          payload:{outcome,previous_attendance_id:null,occurred_at:days(-1)}});
        expect(result.statusCode).toBe(400);
      }
      await expect(h.store.updateCampaignMember(event.id,c,{round2_notes:'不能在会前写会后结论'},actor))
        .rejects.toThrow(/开场时间|活动当天/);
      const result=await h.app.inject({method:'POST',url:path+'/reviews',payload:{
        expected_updated_at:member.updated_at,request_id:randomUUID(),quote:'不应写入',next:{kind:'new',title:'不应创建'}}});
      expect(result.statusCode).toBe(400);
      expect(await h.store.getCustomer360(c)).toMatchObject({interactions:[],followups:[]});
      expect(await roster(event.id)).toMatchObject([{updated_at:member.updated_at,attendance_history:[],reviews:[]}]);
    }
  });

  it('allows backfill but rejects stale attendance, stale next sessions and expired links atomically',async()=>{
    const c=await person(), past=await session(days(-5)), next=await session(days(1));
    await join(past.id,c);
    const changed=await h.store.updateCampaign(past.id,{event_date:days(-4),expected_updated_at:past.updated_at},actor);
    const attend={outcome:'attended',previous_attendance_id:null} as const;
    await expect(h.store.recordCampaignAttendance(past.id,c,{...attend,expected_campaign_updated_at:past.updated_at},actor))
      .rejects.toThrow(/场次已变化/);
    await expect(h.store.recordCampaignAttendance(past.id,c,{...attend,occurred_at:days(2)},actor)).rejects.toThrow(/时间/);
    const fact=await h.store.recordCampaignAttendance(past.id,c,{...attend,occurred_at:changed.event_date!},actor);
    expect(fact.occurred_at).toBe(changed.event_date);
    const m=(await roster(past.id))[0]!;
    const review=(id:string,expected_event_date?:string)=>h.store.reviewCampaignMember(past.id,c,{
      request_id:randomUUID(),expected_updated_at:m.updated_at,next:{kind:'campaign',campaign_id:id,expected_event_date}},actor);
    for(const bad of [await session(days(-8)),await session(days(-2)),await session(null)]){
      await expect(review(bad.id)).rejects.toThrow(/下一场/);
      expect(await roster(bad.id)).toHaveLength(0);
    }
    const moved=await h.store.updateCampaign(next.id,{event_date:days(2),expected_updated_at:next.updated_at},actor);
    await expect(review(next.id,next.event_date!)).rejects.toThrow(/下一场已改期/);
    expect(await roster(next.id)).toHaveLength(0);
    expect((await roster(past.id))[0]!.reviews).toHaveLength(0);
    await review(next.id,moved.event_date!);
    expect(await roster(next.id)).toMatchObject([{customer_id:c,stage:'screened_in'}]);
  });

  it('archives consent, keeps notifications independent and never reuses a backfilled answer',async()=>{
    const c=await person(), other=await person(), event=await session(days(5));
    const first=await h.store.updateCampaignMember(event.id,c,{invite_reply:'accepted',invite_result:'下午三点来'},actor);
    await h.store.updateCampaignMember(event.id,other,{invite_reply:'declined',invite_result:'不参加'},actor);
    const read=async()=>(await roster(event.id)).find(m=>m.id===first.id)!;
    const move=await h.store.updateCampaign(event.id,{event_date:days(4),expected_updated_at:event.updated_at},actor);
    const current=await read();
    expect(current).toMatchObject({invite_reply:null,notified_at:null,ever_invited:true,
      prior_acceptances:[{event_date:event.event_date,quote:'下午三点来',changed_at:move.updated_at}]});
    expect((await roster(event.id)).find(m=>m.customer_id===other)).toMatchObject({invite_reply:'declined',invite_result:'不参加'});
    await expect(h.store.updateCampaignMember(event.id,c,{invite_reply:'accepted',expected_updated_at:first.updated_at},actor))
      .rejects.toThrow(/变化/);
    const notified=await h.store.updateCampaignMember(event.id,c,{notified_at:days(0),expected_updated_at:current.updated_at},actor);
    expect(notified.invite_reply).toBeNull();
    const undone=await h.store.updateCampaignMember(event.id,c,{notified_at:null,expected_updated_at:notified.updated_at},actor);
    expect(undone.invite_reply).toBeNull();
    const old=await h.store.confirmCallResult(c,{request_id:randomUUID(),call:{
      source_call_id:randomUUID(),occurred_at:days(-1),summary:'改期前的答应',outcome:'connected'},
      members:[{campaign_id:event.id,reply:'accepted',expected_updated_at:undone.updated_at}]},actor);
    expect(old.members[0]?.invite_reply).toBeNull();
    const confirmed=await h.store.updateCampaignMember(event.id,c,{invite_reply:'accepted',invite_result:'新时间可以',
      expected_updated_at:old.members[0]!.updated_at,notified_at:days(0)},actor);
    const edit=await h.store.updateCampaign(event.id,{notes:'只改说明',expected_updated_at:move.updated_at},actor);
    expect(await read()).toMatchObject({invite_reply:'accepted',notified_at:confirmed.notified_at,updated_at:confirmed.updated_at});
    await h.store.updateCampaign(event.id,{event_date:event.event_date,expected_updated_at:edit.updated_at},actor);
    expect(await read()).toMatchObject({invite_reply:null,notified_at:null,
      prior_acceptances:[{event_date:move.event_date,quote:'新时间可以'},{event_date:event.event_date,quote:'下午三点来'}]});
  });

  it('keeps the exact accepting phone call separate from older invitation notes after a move',async()=>{
    const c=await person(), event=await session(days(3));
    const first=await h.store.updateCampaignMember(event.id,c,{stage:'screened_in',invite_result:'周一再确认'},actor);
    const {interaction}=await h.store.confirmCallResult(c,{request_id:randomUUID(),call:{
      source_call_id:randomUUID(),occurred_at:days(0),summary:'我可以到',outcome:'connected'},
      members:[{campaign_id:event.id,reply:'accepted',expected_updated_at:first.updated_at}]},actor);
    expect(await roster(event.id)).toMatchObject([{invite_reply:'accepted',reply_interaction_id:interaction.id}]);
    await h.store.updateCampaign(event.id,{event_date:days(4),expected_updated_at:event.updated_at},actor);
    const [after]=await roster(event.id);
    expect(after?.reply_interaction_id).toBeUndefined();
    expect(after).toMatchObject({invite_reply:null,prior_acceptances:[
      {event_date:event.event_date,quote:'周一再确认',interaction_id:interaction.id}]});
    const details=await h.store.getCustomer360(c);
    expect(details.call_links).toMatchObject([{member_id:first.id,interaction_id:interaction.id}]);
  });

  it('serializes competing edits so old-page consent cannot survive a move',async()=>{
    const c=await person(), event=await session(days(3)), m=await join(event.id,c);
    const [move,response]=await Promise.allSettled([
      h.store.updateCampaign(event.id,{event_date:days(4),expected_updated_at:event.updated_at},actor),
      h.store.updateCampaignMember(event.id,c,{expected_updated_at:m.updated_at,invite_reply:'accepted',
        expected_campaign_updated_at:event.updated_at},actor),
    ]);
    expect(move.status).toBe('fulfilled');
    const [row]=await roster(event.id);
    expect(row?.invite_reply).toBeNull();
    if(response.status==='fulfilled')expect(row?.prior_acceptances).toHaveLength(1);
    else expect(response.reason.message).toMatch(/变化/);
  });
});
