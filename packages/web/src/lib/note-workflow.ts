import type { Memo, TodayAppleNote, IntakeItemInput } from '@insurance-crm/shared';

type NoteData={id:string; timestamp:string; title:string; body:string};
export type WorkNote=NoteData & (
  {source:'crm'; note:Memo} |
  {source:'apple'; note:TodayAppleNote}
);
export const noteTypes={all:'全部',work:'工作备忘',customer:'客户备忘',apple:'iCloud'} as const;
export type NoteFilter=keyof typeof noteTypes;

export function workNotes(memos:Memo[],appleNotes:TodayAppleNote[]):WorkNote[] {
  const records:WorkNote[]=[
    ...appleNotes.map(note => ({
      source:'apple' as const,id:note.note_id,timestamp:note.modified_at,title:note.title,body:note.body,note,
    })),
    ...memos.map(note => ({
      source:'crm' as const,id:note.id,timestamp:note.created_at,
      title:note.title || (note.customer_id?'客户备忘':'工作备忘'),body:note.body,note,
    })),
  ];
  records.sort((a,b)=>Date.parse(b.timestamp)-Date.parse(a.timestamp) || a.id.localeCompare(b.id));
  const unique=new Map<string,WorkNote>();
  for(const record of records){
    const key=record.source+':'+record.id;
    if(!unique.has(key))unique.set(key,record);
  }
  return [...unique.values()];
}

export function noteKind(row:WorkNote):Exclude<NoteFilter,'all'> {
  return row.source==='apple'?'apple':row.note.customer_id?'customer':'work';
}
export function filterNotes(rows:WorkNote[],filter:NoteFilter,query:string,customerId?:string) {
  const q=query.trim().toLowerCase();
  return rows.filter(n=>(filter==='all' || noteKind(n)===filter)
    && (!customerId || (n.source==='crm' && n.note.customer_id===customerId))
    && (!q || n.title.toLowerCase().includes(q) || n.body.toLowerCase().includes(q) ||
      (n.source==='apple' && n.note.folder.toLowerCase().includes(q))));
}

export function noteItem(kind:Exclude<NoteFilter,'all'>,title:string,body:string,customerId?:string):IntakeItemInput {
  if(!body.trim()) throw new Error('请填写正文');
  if(body.length>16000) throw new Error('正文最多 16000 字');
  if(kind==='apple' && !title.trim())throw new Error('请填写 iCloud 备忘标题');
  if(kind==='customer' && !customerId)throw new Error('请选择关联客户');
  return {
    operation:'create',title:title.trim(),body,
    ...(kind==='apple'?{destination:'apple_note'}:kind==='customer'?
      {destination:'crm_timeline',customer_id:customerId}:{destination:'crm_work_memo'}),
  };
}
