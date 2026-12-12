import type {CampaignListItem,DeskCustomer} from '@insurance-crm/shared';
import {useEffect,useRef,useState} from 'react';
import {api} from '../api.js';
import {useDialogControl} from '../lib/dialog.js';
import {btn,btnPrimary,selectCls} from '../lib/ui.js';

export function DeskBatch({rows,onClose,onSaved}:{
  rows:DeskCustomer[];onClose:()=>void;onSaved:(message:string)=>void;
}){
  const [campaigns,setCampaigns]=useState<CampaignListItem[]>([]);
  const [id,setId]=useState('');
  const [selected,setSelected]=useState<Set<string>>(()=>new Set());
  const [preview,setPreview]=useState(false);
  const [notice,setNotice]=useState('正在读取活动…');
  const [busy,setBusy]=useState(false);
  const [retry,setRetry]=useState(0);
  const lock=useRef(false);
  const live=useRef(true);
  const {ref}=useDialogControl(true,onClose);
  useEffect(()=>{
    live.current=true;
    let current=true;
    api.getCampaigns().then(all=>{
      if(!current)return;
      const open=all.filter(c=>c.status==='active');
      setCampaigns(open);
      setNotice(open.length?'':'暂无进行中的活动。');
    }).catch(e=>{if(current)setNotice(e instanceof Error?e.message:'读取活动失败')});
    return ()=>{current=false;live.current=false};
  },[retry]);
  const current=campaigns.find(c=>c.id===id);
  const exists=(c:DeskCustomer)=>current?.members.some(m=>m.customer_id===c.id);
  const picked=rows.filter(c=>selected.has(c.id));
  const additions=picked.filter(c=>!exists(c));
  async function confirm(){
    if(!current || !preview || !additions.length || lock.current)return;
    setBusy(true);lock.current=true;
    let saved=0;
    try{
      const fresh=(await api.getCampaigns()).find(c=>c.id===id);
      if(!fresh || fresh.status!=='active'||fresh.updated_at!==current.updated_at
        || additions.some(c=>fresh.members.some(m=>m.customer_id===c.id)))throw new Error('场次或成员已变更，请重新核对。');
      for(const c of additions){
        if(!live.current)return;
        setNotice('已核实 '+saved+' / '+additions.length+' · '+c.name);
        const detail=await api.getCustomer360(c.id);
        if(detail.customer.id!==c.id || detail.customer.status!=='active' || detail.customer.version!==c.version)
          throw new Error(c.name+' 的资料已变化，请刷新名单后核对。');
        if(!live.current)return;
        const member=await api.saveCampaignMember(id,{customer_id:c.id,expected_updated_at:null,stage:'screened_in'});
        const actual=(await api.getCampaigns()).find(a=>a.id===id)?.members.find(m=>m.customer_id===c.id);
        if(!actual || actual.id!==member.id || actual.stage!=='screened_in')throw new Error(c.name+' 的成员记录尚待核对。');
        saved++;
      }
      if(!live.current)return;
      onSaved('已核实加入 '+saved+' 位 · '+current.name);
      onClose();
    }catch(e){
      if(!live.current)return;
      setNotice('已核实 '+saved+' 位。'+(e instanceof Error?e.message:'新成员待核对。')+' 请查看原名单，未核对前不重发。');
      setId('');setPreview(false);setCampaigns([]);
    }finally{lock.current=false;setBusy(false)}
  }
  return <dialog className="crm-modal" ref={ref} aria-label="将本页客户加入已有活动">
    <div className="crm-modal-inner">
      <h2>本页客户加入活动</h2>
      <label>已有活动
        <select className={selectCls} disabled={busy||preview} value={id} onChange={e=>setId(e.target.value)}>
          <option value="">选择进行中的场次</option>
          {campaigns.map(c=><option key={c.id} value={c.id}>{c.name} · {c.event_date?new Date(c.event_date).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}):'时间待定'}</option>)}
        </select>
      </label>
      {notice&&<p role="status">{notice}</p>}
      {current && <><p>新增 {additions.length} 位 · 已在场 {picked.length-additions.length} 位 · 未选 {rows.length-picked.length} 位</p>
        <div className="v2-batch-rows">
          {(preview?picked:rows).map(c=><label key={c.id}>
            <input type="checkbox" disabled={busy||preview} checked={selected.has(c.id)} onChange={()=>{
              const updated=new Set(selected);
              if(!updated.delete(c.id))updated.add(c.id);
              setSelected(updated);
            }}/>
            <span>{c.name} · {c.primary_phone?'尾号 '+c.primary_phone.slice(-4):'待补号码'}</span>
            <small>{exists(c)?'已有 · 跳过':preview?'将入选':''}</small>
          </label>)}
        </div></>}
      <small>只更新已确认的 CRM 场次名单，不发通知、不登记邀约或出席。关闭时将停止后续人员操作，当前已提交的成员请在原场核对。</small>
      <div className="crm-actions">
        <button className={btn} onClick={onClose}>{busy?'停止后续':'关闭'}</button>
        {!campaigns.length&&<button className={btn} onClick={()=>setRetry(x=>x+1)}>重新读取</button>}
        {preview?<><button className={btn} disabled={busy} onClick={()=>setPreview(false)}>修改</button>
            <button className={btnPrimary} disabled={busy} onClick={()=>void confirm()}>{busy?'核对中…':'确认加入 '+additions.length+' 位'}</button></>
          :<button className={btnPrimary} disabled={!current||!additions.length} onClick={()=>setPreview(true)}>预览所选</button>}
      </div>
    </div>
  </dialog>
}
