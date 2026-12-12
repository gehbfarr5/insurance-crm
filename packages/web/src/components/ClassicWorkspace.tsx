import { useEffect, useState } from 'react';
import { btn } from '../lib/ui.js';

export const classicPath = './classic.html';

export async function classicAvailable(signal: AbortSignal) {
  try {
    const response = await fetch(classicPath, {signal, mode: 'same-origin', cache: 'no-store', redirect: 'error'});
    // An unbundled installation returns the normal SPA entry with status 200.
    return response.ok && (await response.text()).includes('<meta name="crm-workspace" content="classic-1.8.2">');
  } catch {
    return false;
  }
}

export function ClassicWorkspace({hasDrafts}: {hasDrafts: boolean}) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 4000);
    void classicAvailable(controller.signal).then(ok => {
      if (!controller.signal.aborted) setAvailable(ok);
      window.clearTimeout(timeout);
    });
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, []);

  if (!available) return null;
  return (
    <div className="v2-appearance flex-wrap">
      <div>
        <p>工作区版本</p>
        <p className="crm-settings-meta mt-1">两版共用已保存的记录。经典版不支持直拨、连续外呼、2.0 待补录和多场答复。</p>
      </div>
      <a className={btn} href={classicPath} onClick={event => {
        if (hasDrafts && !window.confirm('请先保存正在编辑的内容。切换后，本页草稿和待补录在经典版不可见。仍要切换吗？')) {
          event.preventDefault();
        }
      }}>切换到经典版 1.8.2</a>
    </div>
  );
}
