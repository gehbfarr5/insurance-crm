// Run from the repository root after pnpm build, with Playwright on NODE_PATH.
// Memory-only fixtures. The browser allows GETs plus one synthetic draft, never confirmation.
const { chromium } = require('playwright');
for (const key of Object.keys(process.env)) {
  if (/^(ICLOUD_|GOOGLE_|PYICLOUD_|CRM_|KJGX_|AGENT_ACCESS_KEYS_JSON|DATABASE_URL)/.test(key))
    throw Error('Use a clean test environment without ' + key);
}
const assert=require('node:assert/strict');
const {resolve}=require('node:path');
const {readFileSync}=require('node:fs');
const ui=resolve(process.env.WEB_DIST||'packages/web/dist');
const names=['1001','1002'].map(tail=>({customer_id:'11111111-1111-4111-8111-11111111'+tail,customer_name:'同名样例',date:'2026-12-22',days_until:10,kind:'birthday',detail:'生日'}));
(async()=>{
const {buildApp}=await import(resolve('packages/server/dist/app.js'));
const {app,close,store}=await buildApp({storage:'memory',authMode:'dev',logger:false,remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0});
for(const row of names) await store.updateCustomer(row.customer_id,{name:row.customer_name,expected_version:1},{actorType:'human',actorId:'demo'});
const browser=await chromium.launch({executablePath:process.env.CHROMIUM,headless:true});
try {
 const ctx=await browser.newContext({viewport:{width:1126,height:701},serviceWorkers:'block',locale:'zh-CN',timezoneId:'Asia/Shanghai'});
 console.log(new Date().toISOString(),browser.version(),ui,readFileSync(resolve(ui,'index.html'),'utf8').match(/assets\/index-\S+?\.js/)[0]);
 const errors=[];
 await ctx.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url());
   if(u.origin!=='https://localhost') { errors.push('nonlocal'); return route.abort();}
   if(u.pathname==='/api/v1/intake/providers'&&req.method()==='GET')
     return route.fulfill({json:{default_provider:'codex',providers:[{id:'codex',label:'Codex CLI',configured:true,verified:true}]}});
   if(u.pathname==='/api/v1/assistant/route'&&req.method()==='POST'){
     const {provider,text,customer_id}=req.postDataJSON();
     assert.equal(provider,'codex');assert.equal(customer_id,names[1].customer_id);
     return route.fulfill({json:{kind:'intake',preview:{model_status:'configured',draft_id:'synthetic',revision:1,text,
       items:[{id:'draftitem',destination:'crm_timeline',operation:'create',body:text,customer_id,ready:true}]}}});
   }
   if(req.method()!=='GET'){errors.push(req.method()+' '+u.pathname);return route.abort();}
   if(!u.pathname.startsWith('/api/'))return route.fulfill({path:resolve(ui,'.'+(u.pathname==='/'?'/index.html':u.pathname))});
   const res=await app.inject({method:'GET',url:u.pathname+u.search,headers:req.headers()});
   if(u.pathname==='/api/v1/today/insights')return route.fulfill({json:{...res.json(),care_moments:names}});
   return route.fulfill({status:res.statusCode,contentType:'application/json',body:res.rawPayload});
 });
 const page=await ctx.newPage();
 page.on('pageerror',err=>{console.error(err.message);errors.push(err.message)});
 page.setDefaultTimeout(4000);
 const nav=label=>page.locator('nav [aria-label="'+label+'"]').click();
 const care=i=>page.locator('.today-care-row .today-row-act').nth(i).click();
 const field=page.locator('.today-composer textarea');
 await page.goto('https://localhost/');
 await nav('今日'); await care(0);
 await page.waitForFunction(()=>document.querySelector('.today-composer textarea')?.value);
 assert.match(await field.inputValue(),/同名样例/);
 const newer='乙客户的新草稿，稍后继续';
 await field.fill(newer);await nav('今日');await nav('助手');
 await field.waitFor();
 await page.waitForTimeout(200);
 assert.equal(await field.inputValue(),newer,'跨页后旧预填不应覆盖编辑稿');
 assert.equal(await page.locator('.today-composer .today-ctx-chip').count(),0,'全量替换文稿后不能沿用旧客户');
 await nav('今日');await care(1);
 assert.equal(await field.inputValue(),newer,'新预填不能覆盖已有编辑稿');
 await field.fill('');
 await nav('今日');await care(1);
 await page.locator('.today-composer .today-ctx-chip').waitFor();
 await page.locator('.ac-ai-trigger').click();
 await page.locator('.agent-chat textarea').evaluate(el=>el.setSelectionRange(el.value.length,el.value.length));
 await page.locator('.agent-chat textarea').pressSequentially(' + follow up');
 await page.getByRole('button',{name:'在助手中继续'}).click();
 assert.match(await field.inputValue(),/follow up$/);
 await page.locator('.ac-ai-trigger').click();
 await page.locator('.agent-chat').getByText('保顾 Agent · 可用',{exact:true}).waitFor();
 await page.locator('.agent-chat textarea').press('Enter');
 await page.locator('dialog[open] textarea[placeholder^="例如"]').waitFor();
 const entry=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('crm.v1.composer'))[0]);
 assert.equal(entry.person.id,names[1].customer_id);
 assert.match(entry.text,/follow up$/);
 console.log('PASS 旧预填一次消费、保护编辑稿、同名客户按 ID、快捷聊天往返、Agent 预览');
 await page.getByRole('button',{name:'收起',exact:true}).click();
 await page.locator('.today-composer input[type=file]').setInputFiles({name:'draft.txt',mimeType:'text/plain',buffer:Buffer.from('合成文本')});
 await nav('今日');await care(0);
 assert.equal(await field.inputValue(),'','附件草稿不能被新预填覆盖');
 await page.locator('.today-ctx-chip--file').waitFor();
 await page.locator('.ac-ai-trigger').click();
 await page.getByText('草稿有附件，请在助手中继续整理。').waitFor();
 assert.equal(await page.locator('.agent-quick-composer button[type=submit]').isDisabled(),true);
 await page.getByRole('button',{name:'在助手中继续'}).click();
 await page.getByRole('button',{name:'移除 draft.txt'}).click();
 await field.fill('来自主助手的独立草稿');
 await nav('今日');
 await page.locator('.today-care-row .today-result-row').nth(0).click();
 await page.locator('.ac-split-topbar').getByText('记一笔').click();
 const note=page.locator('dialog[open] textarea[placeholder^="例如"]');
 assert.equal(await note.inputValue(),'','档案新客户不应继承同名旧稿');
 await note.fill('甲客户的独立原文草稿');
 await page.getByRole('button',{name:'收起',exact:true}).click();
 await nav('助手');
 assert.equal(await field.inputValue(),'来自主助手的独立草稿');
 await nav('今日');await page.locator('.today-care-row .today-result-row').nth(0).click();
 await page.locator('.ac-split-topbar').getByText('记一笔').click();
 assert.equal(await note.inputValue(),'甲客户的独立原文草稿');
 console.log('PASS 附件保护、同名客户档案独立草稿及跨工作区回读');
 assert.deepEqual(errors,[]);
} finally {await browser.close();await close();}
})().catch(e=>{console.error(e);process.exit(1)});
