import { isWechatTask, WECHAT_PREFIX, wechatTitle, type Followup } from '@insurance-crm/shared';
import { actionLabels } from './campaign-workflow.js';

export type Service = Pick<Followup, 'action_type' | 'title'>;
export function preferredPlan(reason?:string|null): Service {
  if (!reason) return { title:'回电',action_type:'call' };
  return { title:reason.includes('仅微信') ? wechatTitle() : reason.includes('号码') ? '核对联系方式' : '核对联系偏好', action_type:'other' };
}
export function planLabel(task: Service) {
  return isWechatTask(task) ? '微信' : actionLabels[task.action_type];
}

// Store the channel in the established title prefix, but edit only the subject.
export function taskTitleField(task:{action_type?:string;title:string}) {
  const wechat = isWechatTask(task);
  const prefix = WECHAT_PREFIX+' · ';
  return {
    wechat, maxLength:wechat ? 500-prefix.length : 500,
    value:wechat ? task.title.replace(/^微信跟进(?: · |$)/,'') : task.title,
    write:(value:string)=> !wechat || value.startsWith(prefix) || value===WECHAT_PREFIX ? value :
      value ? prefix+value : WECHAT_PREFIX,
  };
}

export function channelChange(type:string, title:string): Service {
  if (type === 'wechat') return { action_type:'other',title:wechatTitle(title) };
  return { action_type:type as Service['action_type'],title:title.replace(/^微信跟进(?: · |$)/, '') };
}
export { allowsWechat } from '@insurance-crm/shared';
export const timedDraft = (d:{day:string;time:string}) => d.day && d.time ? d.day+'T'+d.time+':00+08:00' : null;
