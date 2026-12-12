import { useRef, useState } from 'react';
import type { ImportStagingItem } from '@insurance-crm/shared';
import { req } from '../api.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import { importBatch, previewImport, type ImportLine } from '../lib/import-preview.js';

interface Props { onToast:(message:string)=>void; onChanged:()=>void }

export function ImportReviewIntake({onToast,onChanged}:Props) {
  const [raw, setRaw] = useState('');
  const [lines, setLines] = useState<ImportLine[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const fileSequence = useRef(0);
  const update = (text:string) => {
    fileSequence.current++;
    setRaw(text); setSelected([]); setLines([]); setMessage('');
  };
  function parse() {
    fileSequence.current++;
    try {
      const result = previewImport(raw);
      setLines(result); setSelected(result.filter(l=>!l.blocked).map(l=>l.row)); setMessage('');
    } catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
  }
  async function submit() {
    if (lock.current || !selected.length) return;
    lock.current=true;
    setBusy(true);
    const held = lines.filter(l=>selected.includes(l.row) && !l.blocked);
    const sent = new Set<number>();
    let prior = 0;
    try {
      const batch = await importBatch(lines);
      for (const {row,draft,warnings} of held) {
        setMessage('正在暂存第 ' + (sent.size + 1) + ' / ' + held.length + ' 条');
        const item = await req<ImportStagingItem>('api/v1/staging', {method:'POST',body:JSON.stringify({
          source_kind:'excel_upload', batch_id:batch, source_ref:'crm2:row:'+row,
          normalized_draft:draft, validation_warnings:warnings,
        })});
        if (!item.id || item.batch_id!==batch || item.source_ref!=='crm2:row:'+row) throw new Error('暂存结果不匹配');
        if (item.status!=='pending_review') prior++;
        sent.add(row);
      }
      const summary = '本批待审 ' + (sent.size-prior) + ' 条，已有决定 ' + prior + ' 条。暂存不会直接建档。';
      setMessage(summary);
      onToast(summary);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setMessage('已核对 ' + sent.size + ' 条。其余暂存未确认，请先检查待审列表。' + message);
    } finally {
      setSelected(selected.filter(id=>!sent.has(id)));
      setBusy(false);
      lock.current=false;
      onChanged();
    }
  }
  return <details className="my-3 rounded-lg border border-[var(--card-border)]">
    <summary className="cursor-pointer px-3 py-2 text-sm font-medium">粘贴名单或导入 CSV</summary>
    <div className="space-y-3 px-3 pb-3 text-[13px]">
      <p>可粘贴 Excel 表格或输入姓名、电话、地址及备注，每人一行。支持制表符、逗号和 UTF-8 CSV。先预览，送入待审后逐人确认。</p>
      <input type="file" aria-label="选择名单文件" accept=".csv,.tsv,.txt,text/csv,text/plain" className="block max-w-full text-xs"
        disabled={busy} onChange={async event=>{
          const file=event.currentTarget.files?.[0];
          event.currentTarget.value='';
          if (!file) return;
          update('');
          const id=fileSequence.current;
          try {
            const text=await file.text();
            if (id!==fileSequence.current) return;
            if (text.includes('\uFFFD')) throw new Error('文件编码不正确，请另存为 UTF-8 CSV。');
            update(text);
          } catch (error) {
            if (id===fileSequence.current) setMessage(error instanceof Error?error.message:'文件读取失败');
          }
        }}/>
      <textarea className={inputCls+' w-full !h-auto resize-y'} value={raw} rows={4} disabled={busy}
        aria-label="名单内容" placeholder="姓名,电话,地址,备注" onChange={e=>update(e.target.value)} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy || !raw.trim()} className={btn} onClick={parse}>预览名单</button>
        <button type="button" disabled={busy} className={btn} onClick={()=>update('')}>清空</button>
        {lines.length>0 && <button type="button" className={btnPrimary} disabled={busy || !selected.length} onClick={()=>void submit()}>
          {busy?'暂存中…':'送入待审 '+selected.length+' 位'}
        </button>}
      </div>
      {message && <p role="status" className="break-words">{message}</p>}
      {lines.length>0 && <div className="max-h-72 divide-y overflow-auto rounded-md border border-[var(--card-border)]">
        {lines.map(({row,draft,warnings,blocked})=><label className="flex items-start gap-2 px-3 py-2" key={row}>
          <input type="checkbox" className="mt-1" disabled={busy||blocked} checked={selected.includes(row)}
            onChange={e=>setSelected(e.target.checked?[...selected,row]:selected.filter(id=>id!==row))}/>
          <span className="min-w-0 break-words"><span>{row}　{draft.name || '姓名缺失'}　{draft.primary_phone}</span>
            <span className="block text-xs text-[color:var(--muted-foreground)]">{[draft.address,draft.note].filter(Boolean).join(' · ')}</span>
            {warnings.length>0 && <span className="block text-xs">{warnings.join(' · ')}</span>}
          </span>
        </label>)}
      </div>}
    </div>
  </details>;
}
