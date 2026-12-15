// Use the built web client and a real local Fastify server with synthetic data only.
// Run from the repository root: node --import tsx scripts/tests/agent-connect-web.mjs
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
for(const key of Object.keys(process.env)){
  if(!['HOME','PATH','LANG','TMPDIR','NODE_PATH','CHROMIUM','EVIDENCE_DIR'].includes(key))delete process.env[key];
}
const {buildApp}=await import('../../packages/server/src/app.ts');
import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
const {chromium}=createRequire(import.meta.url)('playwright')
const token=randomUUID(),advisor='human_test',opts={authMode:'bearer',storage:'memory',agentKeys:{[advisor]:randomUUID()},assistant:{publicBase:'https://synthetic.invalid',connections:[{advisor,id:'codex',token,customers:'all',max_mode:'propose'}]}};
// Local in-memory customer flows use the real router and a synthetic model.
process.env.CRM_INTAKE_WORKER_TOKEN=randomUUID();
const {workerHeartbeat}=await import('../../packages/server/src/services/intake-worker.ts');
workerHeartbeat(['antigravity']);
opts.todayQueryPrompt=async(_,text)=>JSON.stringify(text.includes('周四')?
  {replies:[{event:'周四',reply:'accepted'},{event:'周六',reply:'tentative'}]}:{replies:[]});
const h=await buildApp(opts);const {app}=h;
const origin=await app.listen({host:'127.0.0.1',port:0});
const b=await chromium.launch({executablePath:process.env.CHROMIUM});
const out=(process.env.EVIDENCE_DIR??mkdtempSync(join(tmpdir(),'baogu-web-')) )+'/';
console.log(new Date().toISOString(),'Chromium',b.version(),'Node',process.version);
const errors=[];
try{
const api=async(path,payload)=>{const r=await app.inject({method:'POST',url:'/api/v1/assistant/'+path,headers:{authorization:'Bearer '+opts.agentKeys[advisor]},payload});assert.equal(r.statusCode,200,r.body.slice(0,180));return r.json()};
for(const mode of ['read','propose'])await api('connections/codex',{mode});
const tool=async(name,args)=>{const r=await app.inject({method:'POST',url:'/crm-agent-mcp',headers:{authorization:'Bearer '+token},payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}});const result=r.json().result;assert(!result.isError,r.body.slice(0,150));return result.structuredContent};
for(const [width,height] of [[390,844],[430,932],[767,900],[768,900],[1126,701],[1280,800],[1440,900]]){
 const context=await b.newContext({viewport:{width,height},serviceWorkers:'block',isMobile:width<768,hasTouch:width<500,colorScheme:[430,1280].includes(width)?'dark':'light',locale:'zh-CN',reducedMotion:'reduce'});
 const page=await context.newPage();page.setDefaultTimeout(5000);
 await page.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
 page.on('pageerror',e=>{errors.push(e.message);console.error('pageerror',e.message)});
 page.on('response',r=>{if(r.status()>=400&&r.url().includes('/assistant/'))errors.push([r.url(),r.status()])});
 await page.addInitScript(value=>localStorage.setItem('crm_bearer_token',value),opts.agentKeys[advisor]);
 const shot=async name=>{
   await page.evaluate(()=>document.fonts.ready);
   await page.waitForTimeout(180);
   const bounds=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('dialog[open],dialog[open] .workflow-content')].map(e=>[e.clientWidth,e.scrollWidth]));
   await page.screenshot({path:out+name+width+'.png'});
   assert(bounds.every(([a,b])=>b<=a+1),JSON.stringify(bounds));
 };
 const dialog=page.locator('dialog[open]').last();
 const press=async name=>dialog.getByRole('button',{name,exact:true}).click();
 try{
   const {selection_id}=(await tool('find_customers',{query:'1001'})).items[0];
   const {review_url,proposal_id}=await tool('propose_followup',{selection_id,request_id:randomUUID(),text:'周五带合同过去，时间还没定。测试 '+width,next:{kind:'new',title:'准备纸质合同 '+width,action_type:'visit'}});
   assert(review_url.endsWith(proposal_id));
   await page.goto(origin+'/'+new URL(review_url).hash);
   await press('核对最新资料');
   await dialog.getByText(/已核对客户、原话及变更/).waitFor();
   await shot('review');
   assert.equal((await tool('proposal_status',{proposal_id})).status,'ready');
   assert.equal(await dialog.getByText('确认写入 CRM').isEnabled(),false);
   await dialog.getByRole('checkbox').check();
   await press('确认写入 CRM');
   await dialog.getByText(/顾问已确认，所选记录已核实/).waitFor();
   await shot('receipt');await press('完成');await dialog.waitFor({state:'hidden'});
   assert.equal((await tool('proposal_status',{proposal_id})).status,'verified');
   assert(!new URL(page.url()).hash);
   const again=await tool('propose_followup',{selection_id,request_id:randomUUID(),text:'新建议到达回执页，拒绝测试'});
   await page.goto(origin+'/'+new URL(again.review_url).hash);
   await dialog.getByText('新建议到达回执页，拒绝测试').last().waitFor();
   await press('拒绝');await press('确认拒绝');await press('完成');
   assert.equal((await tool('proposal_status',{proposal_id:again.proposal_id})).status,'rejected');
   await dialog.waitFor({state:'hidden'});
   await page.goto(origin+'/');
   const entry=page.getByRole('group',{name:'展业助手'});await entry.waitFor();
   await shot('home');
   await entry.getByText('查客户',{exact:true}).click();
   await dialog.getByPlaceholder('输入姓名或末四位').fill('1001');await press('查找客户');
   await dialog.locator('.assistant-option').filter({hasText:'林致远'}).click();
   await dialog.getByText('最近一次有效联系').waitFor();
   const summary=await dialog.innerText();
   assert(summary.includes('准备纸质合同 '+width));
   assert(!/T\d\d:\d\d:\d\d/.test(summary));

   await shot('brief');
   await press('整理跟进');
   await dialog.locator('textarea').first().fill('周四答应来，周六待定，明天下午三点按原计划回电。');
   await press('交给 Agent 整理');
   await dialog.getByText(/Agent 已整理 · 待核对/).waitFor();
   await shot('follow');
   await dialog.locator('textarea').first().fill('无活动日，客户说以后有空再聊。');
   assert(await dialog.getByRole('button',{name:'生成核对预览'}).isDisabled());
   await press('交给 Agent 整理');
   await press('生成核对预览');
   await dialog.getByText(/已核对客户、原话及变更/).waitFor();
   assert((await dialog.innerText()).includes('不变更待办'));
   await dialog.getByRole('checkbox').check();
   await press('确认写入 CRM');
   await dialog.getByText(/顾问已确认，所选记录已核实/).waitFor();
   await press('完成');await dialog.waitFor({state:'hidden'});
   if(width===1126){
     await page.goto(origin+'/');
     await page.getByRole('button',{name:'设置',exact:true}).first().click();
     await page.getByRole('button',{name:'外部助手',exact:true}).first().click();
     const selector=page.getByLabel('Codex 访问权限');
     await selector.waitFor();await selector.scrollIntoViewIfNeeded();await shot('settings');
     assert.equal(await selector.inputValue(),'propose');
   }
   console.log('PASS',width,'external → advisor → receipt → web search → local drafting');
 }catch(e){console.log('width',width,'failed',e.message,(await page.locator('body').innerText()).slice(-510));await page.screenshot({path:out+'fail'+width+'.png'});throw e;}
 await context.close()
}
assert.deepEqual(errors,[])
}finally{await b.close();await h.close()}
