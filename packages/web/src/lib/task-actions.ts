import { isCallTask, wechatTitle } from '@insurance-crm/shared';
import type { Followup } from '@insurance-crm/shared';
import { ApiRequestError, req } from '../api.js';
import { dismissToast, pushToast } from './toast-bus.js';
import { todayCacheSession } from './today-cache.js';
import { plannedTime, sameDeadline } from './task-workflow.js';

type Change = { status:'done'|'open'; due_at?:never } | { due_at:string|null; status?:never } | { wechat:true; due_at?:never; status?:never };
export async function writeCrmTask(task:Followup, change:Change) {
  if(task.icloud_reminder_id || task.status==='cancelled') throw new Error('请先核对原待办，不能直接修改。');
  const status=change.status??task.status;
  const due=change.due_at===undefined ? task.due_at : change.due_at;
  const channel = 'wechat' in change ? { action_type:'other' as const, title:wechatTitle(task.title) } : null;
  if (channel && (!isCallTask(task) || task.status !== 'open')) throw new Error('请核对需要更改的原回电待办');
  let result:Followup;
  try {
    result=await req<Followup>('api/v1/followups/'+task.id,{method:'PATCH',
      body:JSON.stringify({...(channel??change),expected_version:task.version,destination:'crm_only',request_id:crypto.randomUUID()})});
  } catch(e) {
    if(e instanceof ApiRequestError && e.status===409)throw new Error('待办已变化，请刷新后核对，未覆盖新记录。');
    throw e;
  }
  let read:Followup[];
  try {
    read=await req<Followup[]>('api/v1/followups?customer_id='+task.customer_id);
  } catch(e) {
    throw new Error('待办已提交，读回中断，请刷新核对原记录。'+(e instanceof Error?' '+e.message:''));
  }
  const saved=read.find(f=>f.id===task.id && f.customer_id===task.customer_id);
  if(!saved || result.id!==task.id || saved.version!==result.version || saved.version!==task.version+1 ||
      saved.status!==status || saved.icloud_reminder_id || !sameDeadline(saved.due_at,due) ||
      saved.interaction_id!==task.interaction_id || saved.priority!==task.priority || saved.notes!==task.notes ||
      saved.action_type!==(channel?.action_type??task.action_type) || saved.title!==(channel?.title??task.title)) {
    throw new Error('待办提交后尚未核对一致，请刷新查看原记录。');
  }
  return saved;
}

// Undo is a versioned transition of one CRM row, never a delayed first write.
export async function changeCrmTask(task:Followup, owner:string, change:Change, refresh:()=>void) {
  const session=todayCacheSession();
  const saved=await writeCrmTask(task,change);
  const id='task-result-'+saved.id;
  const title=saved.title.length>60 ? saved.title.slice(0,60)+'…' : saved.title;
  const text=owner+' · '+title;
  const deadline=plannedTime(saved.due_at);
  refresh();
  if (session!==todayCacheSession()) return saved;
  dismissToast(id);
  if(change.status==='done'){
    pushToast({id,text:'已完成 · '+text,note:deadline+' · 仅 CRM',durationMs:9000,undoLabel:'撤销',
      undoDescription:'撤销完成 '+text+' '+deadline,
      onUndo:async()=>{
        try {
          if(session!==todayCacheSession())throw new Error('登录已变化，请到已完成列表核对。');
          await writeCrmTask(saved,{status:'open'});
          pushToast({text:'已撤销完成 · '+text,note:deadline});
        } catch(e) {
          pushToast({text:'撤销待核对 · '+text,note:e instanceof Error?e.message:'请到已完成列表核对。',durationMs:8000});
        } finally {refresh()}
      },
    });
  }else{
    pushToast({id,text:('wechat' in change?'已改为微信跟进 · ':change.status?'已恢复 · ':'已改期 · ')+text,note:deadline+' · 仅 CRM'});
  }
  return saved;
}
