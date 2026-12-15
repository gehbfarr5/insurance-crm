// Optional local browser driver for agent-model-smoke.mjs. The app owns an isolated memory store.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export async function modelBrowser({app,advisor,scenario,provider,text,executablePath,evidence}){
  const {chromium}=createRequire(import.meta.url)('playwright');
  const out=evidence||mkdtempSync(join(tmpdir(),'crm-agent-web-'));
  mkdirSync(out,{recursive:true});
  const origin=await app.listen({host:'127.0.0.1',port:0});
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const browser=await chromium.launch({executablePath});
  const memo=scenario==='memo';
  const id=provider+'-'+scenario;
  const read=async path=>{
    const response=await fetch(origin+'/api/v1/'+path,{redirect:'error',headers:{authorization:'Bearer '+advisor}});
    assert.equal(response.status,200,'Local readback failed: '+path);
    return response.json();
  };
  try{
    const viewport=memo?{width:1280,height:920}:{width:430,height:932};
    const page=await browser.newPage({serviceWorkers:'block',locale:'zh-CN',timezoneId:'Asia/Shanghai',
      viewport,isMobile:!memo,hasTouch:!memo,reducedMotion:'reduce'});
    page.setDefaultTimeout(8000);
    const issues=[];
    const calls=[];
    let confirmation;
    page.on('pageerror',()=>issues.push('browser error'));
    page.on('response',r=>{if(r.status()>=400&&r.url().includes('/assistant/'))issues.push(r.status());});
    await page.route('**/*',route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin===origin){
        if(request.method()==='GET')return route.continue();
        const path=url.pathname.replace(/^\/api\/v1\//,'');
        if(request.method()==='POST'){
          const body=request.postDataJSON();
          const valid=path==='assistant/route'
            ? !calls.length && body?.text===text && body.provider===provider && Object.keys(body).length===2
            : !memo && path==='assistant/find_customers' ? body.query==='林致远'
            : !memo && path==='assistant/customer_brief' ? !!body.selection_id
            : memo && path==='intake/confirm' && confirmation && body.confirmed===true &&
              body.draft_id===confirmation.draft_id && body.revision===confirmation.revision &&
              body.item_ids.length===1 && body.item_ids[0]===confirmation.items[0].id;
          if(valid && !calls.includes(path)){calls.push(path);return route.continue();}
        }
      }
      issues.push('unexpected browser request');
      return route.abort();
    });
    await page.addInitScript(secret=>{
      localStorage.setItem('crm_bearer_token',secret);
      localStorage.setItem('crm.v1.provider','manual');
    },advisor);
    const shot=async name=>{
      await page.evaluate(()=>document.fonts.ready);
      const bounds=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('dialog[open],.workflow-content')]
        .map(el=>el.scrollWidth-el.clientWidth));
      assert(bounds.every(n=>n<=1),'horizontal overflow');
      await page.screenshot({path:join(out,id+'-'+name+'.png'),animations:'disabled'});
    };
    const before=await read('memos?limit=500');
    const proposals=await read('assistant/proposals');
    const tasks=await read('followups?status=open');
    await page.goto(origin+'/');
    const home=page.locator('.today-agent');
    await home.getByText('保顾 Agent · 可用',{exact:true}).waitFor();
    if(!memo)await page.getByRole('button',{name:'快捷聊天',exact:true}).click();
    const form=memo?home:page.locator('.agent-chat');
    await form.getByText('保顾 Agent · 可用',{exact:true}).waitFor();
    assert.doesNotMatch(await form.innerText(),/手动整理/);
    await form.locator('textarea').fill(text);
    await shot('input');
    const response=page.waitForResponse(r=>r.url()===origin+'/api/v1/assistant/route',{timeout:105000})
      .then(async r=>({statusCode:r.status(),body:await r.text()})).catch(error=>({error}));
    await form.locator('button[data-send]').click();
    console.log(new Date().toISOString(),'Local memory CRM',browser.version(),viewport.width,viewport.height,id);
    return {
      response:async()=>{
        const result=await response;
        if(result.error)throw result.error;
        return {...result,json:()=>JSON.parse(result.body)};
      },
      verify:async item=>{
        if(memo){
          const dialog=page.locator('dialog.crm-intake[open]');
          const button=dialog.getByRole('button',{name:'确认写入所选 1 项',exact:true});
          await button.waitFor();
          assert(await button.isEnabled());
          assert((await dialog.locator('textarea').evaluateAll(nodes=>nodes.map(n=>n.value))).includes(item.preview.items[0].body));
          assert.deepEqual(await read('memos?limit=500'),before);
          assert.deepEqual(calls,['assistant/route']);
          await shot('preview');
          confirmation=item.preview;
          await button.click();
          await dialog.getByText(/已写入 1 项/).first().waitFor();
          const written=(await read('memos?limit=500')).filter(row=>!before.some(prior=>prior.id===row.id));
          assert.equal(written.length,1);
          assert.equal(written[0].id,item.preview.items[0].id);
          assert.equal(written[0].body,item.preview.items[0].body);
          assert(!written[0].customer_id);
          assert.deepEqual(calls,['assistant/route','intake/confirm']);
          await shot('verified');
          console.log('CRM memos before approval',before.length,'new after approval',written.length,'verified by ID and body');
        }else{
          const dialog=page.locator('dialog.workflow-panel[open]');
          await dialog.getByText('Agent 已整理 · 待核对',{exact:true}).waitFor();
          assert.match(await dialog.innerText(),/林致远/);
          assert.equal(await dialog.locator('textarea').first().inputValue(),text);
          assert.equal(await dialog.getByRole('combobox',{name:'通话结果',exact:true}).inputValue(),'connected');
          assert(await dialog.getByRole('button',{name:'生成核对预览'}).isDisabled());
          assert.deepEqual(calls,['assistant/route','assistant/find_customers','assistant/customer_brief']);
          assert.deepEqual(await read('memos?limit=500'),before);
          await shot('draft');
          console.log('Matched synthetic customer, original text and call draft verified. No proposal or confirmation.');
        }
        assert.deepEqual(await read('assistant/proposals'),proposals);
        assert.deepEqual(await read('followups?status=open'),tasks);
        assert.deepEqual(issues,[]);
      },
      close:()=>browser.close(),
    };
  }catch(error){await browser.close();throw error;}
}
