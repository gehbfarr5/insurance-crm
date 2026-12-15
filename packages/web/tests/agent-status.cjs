// Chromium regression on the built web app. Every network response is synthetic.
const {chromium}=require('playwright');
const {resolve}=require('node:path');
const assert=require('node:assert/strict');
const dist=resolve(process.env.WEB_DIST||'packages/web/dist');
async function test(browser,width,height){
 const page=await browser.newPage({locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block',viewport:{width,height},hasTouch:width<768});
 const problems=[],calls=[];
 let state='online', fail=true;
 page.setDefaultTimeout(3500);
 page.on('pageerror',e=>problems.push(e.message));
 await page.addInitScript(()=>localStorage.setItem('crm.v1.provider','manual'));
 await page.route('**/*',async route=>{
   const req=route.request(), url=new URL(req.url()),p=url.pathname;
   const json=value=>route.fulfill({json:value});
   const block=()=>{problems.push(req.method()+' '+p);return route.abort()};
   if(url.origin!=='https://localhost')return block();
   if(p==='/classic.html')return route.fulfill({status:404,body:'N/A'});
   if(!p.startsWith('/api/'))return req.method()==='GET'?route.fulfill({path:resolve(dist,p==='/'?'index.html':'.'+p)}):block();
   const body=req.postDataJSON();
   if(req.method()==='POST'){
    calls.push({p,body});
    if(p==='/api/v1/assistant/route'||p==='/api/v1/intake/preview'){
     if(fail)return route.fulfill({status:503,json:{message:'合成故障，请重试。'}});
     let preview={draft_id:'fake',revision:1,model_status:'configured',text:body.text,items:[{id:'fake',operation:'create',destination:'crm_work_memo',body:'测试工作备忘',ready:true}]};
     return json(p.endsWith('route')?{kind:'intake',preview}:preview);
    }
    if(p.startsWith('/api/v1/intake/providers/')&&p.endsWith('/probe')){
      const id=p.split('/').at(-2);
      return json({provider:{id,label:id==='codex'?'Codex':'Antigravity CLI',configured:true,verified:true}});
    }
    return block();
   }
   if(req.method()!=='GET')return block();
   if(p==='/api/v1/intake/providers'){
     if(state==='error')return route.fulfill({status:503,json:{message:'模拟读取失败'}});
     return json({default_provider:'codex',providers:[
      {id:'antigravity',label:'Antigravity CLI',configured:true,verified:true,worker_status:'online'},
      {id:'codex',label:'Codex',configured:state!=='offline',verified:false,worker_status:state,reason:state==='offline'?'模拟离线':undefined},
      {id:'deepseek',label:'DeepSeek',configured:true,verified:false,worker_status:'offline'},
      {id:'custom',label:'自定义 API',configured:false,verified:false,reason:'未配置'}
     ]});
   }
   if(p==='/api/v1/assistant/pending-count')return json({count:3,by_source:{internal:1,external:2}});
   if(p==='/api/v1/workspace/stats')return json({stats:{total_customers:2}});
   if(p==='/api/v1/followups')return json([]);
   if(p==='/api/v1/screenings'||p==='/api/v1/apple-deliveries')return json({items:[]});
   if(/\/(staging|sync\/conflicts|kjgx\/jobs)$/.test(p))return json([]);
   if(p==='/api/v1/google/status')return json({write_gates:{},configured:false});
   if(/\/status$/.test(p))return json({});
   return block();
 });
 const get=sel=>page.locator(sel), shot=async name=>{
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0,name);
  if(process.env.EVIDENCE_DIR)await page.screenshot({path:resolve(process.env.EVIDENCE_DIR,width+'-'+name+'.png'),animations:'disabled'});
 };
 const home=get('.today-agent'), input=home.locator('textarea'), send=home.locator('button[data-send]'),summary=home.locator('summary');
 try{
   await page.goto('https://localhost/');
   await home.getByText('保顾 Agent · 可用',{exact:true}).waitFor();
   await home.getByText('Agent 建议待核对 · 3',{exact:true}).waitFor();
   assert.doesNotMatch(await home.innerText(),/手动整理|Codex|Antigravity/);
   await shot('home');
   await summary.click();
   await home.getByText('本次输入由 Codex',{exact:false}).waitFor();
   await shot('detail');
   await input.fill('合成工作备忘');
   await send.click();
   await home.getByText('合成故障，请重试。').waitFor();
   assert.equal(await input.inputValue(),'合成工作备忘');
   assert.deepEqual(calls[0],{p:'/api/v1/assistant/route',body:{provider:'codex',text:'合成工作备忘'}});
   await shot('failure');
   for(const [s,expected] of [['busy','忙碌'],['offline','暂不可用'],['error','暂不可用'],['online','可用']]){
    state=s;
    if(!(await home.locator('details').getAttribute('open')!==null))await summary.click();
    await home.locator('summary+.agent-service-info button').click();
    await home.locator('.agent-service-title[data-status="'+expected+'"]').waitFor();
    assert.equal(await send.isEnabled(),state==='online');
    if(s==='error')await home.getByText(/模拟读取失败/).last().waitFor();
   }
   assert.equal(calls.length,1);
   fail=false;
   await home.getByRole('button',{name:'重试',exact:true}).click();
   const approval=page.getByRole('button',{name:'确认写入所选 1 项'});
   await approval.waitFor();
   assert.equal(calls.length,2);
   assert.doesNotMatch(await get('.crm-intake').innerText(),/手动整理|添加指定事项/);
   await shot('preview');
   const original=get('.crm-intake textarea').first();
   await original.fill('合成工作备忘已修改');
   await get('.crm-intake').getByText(/原始输入已修改/).waitFor();
   assert.equal(await approval.count(),0);
   await get('.crm-intake').getByRole('button',{name:'交给 Agent 整理'}).click();
   await approval.waitFor();
   assert.equal(calls.at(-1).p,'/api/v1/intake/preview');
   assert.equal(calls.at(-1).body.provider,'codex');
   assert(!Object.hasOwn(calls.at(-1).body,'items'));
   await get('.crm-intake').getByRole('button',{name:'收起',exact:true}).click();
   await get('.crm-intake').waitFor({state:'hidden'});
   await page.getByRole('button',{name:'快捷聊天',exact:true}).click();
   const quick=get('.agent-chat');
   await quick.getByText('保顾 Agent · 可用').waitFor();
   await quick.locator('textarea').fill('快捷合成备忘');
   await shot('quick');
   await quick.locator('button[data-send]').click();
   await approval.waitFor();
   assert.equal(calls.length,4);
   await get('.crm-intake').getByRole('button',{name:'收起',exact:true}).click();
   await get('.crm-intake').waitFor({state:'hidden'});
   if(width<768)await get('.ac-mobile-sidebar-toggle').click();
   await get('.ac-sidebar-item').filter({hasText:'设置'}).click();
   await get('.crm-provider select').waitFor();
   await get('.crm-provider select option[value="codex"]').waitFor({state:'attached'});
   assert.equal(await get('.crm-provider select').inputValue(),'codex');
   assert.equal(await get('.crm-provider option[value=custom]').evaluate(el=>el.disabled),true);
   const manager=get('.crm-service-manager');
   const service=name=>manager.getByRole('listitem').filter({hasText:name});
   await manager.getByText('服务管理',{exact:true}).waitFor();
   assert.match(await service('Codex').innerText(),/CLI · 服务器默认 · 本设备所选/);
   assert.match(await service('DeepSeek').innerText(),/已配置，待验证/);
   assert.match(await service('自定义 API').innerText(),/未配置/);
   assert.equal(await service('自定义 API').getByRole('button').count(),0);
   assert.match(await manager.innerText(),/MCP/);
   await get('.crm-provider select').selectOption('antigravity');
   await get('.crm-provider button').filter({hasText:'测试连接'}).click();
   await get('.crm-provider').getByText(/已通过合成连接测试/).waitFor();
   await shot('settings');
   assert(!calls.some(c=>c.p.includes('confirm')||c.p.includes('propose')));
   assert.deepEqual(problems,[]);
   assert.equal(await page.evaluate(()=>localStorage.getItem('crm.v1.provider')),'antigravity');
   assert.equal(calls.at(-1).p,'/api/v1/intake/providers/antigravity/probe');
   assert.equal(calls[3].body.provider,'codex');
   await manager.getByRole('button',{name:'测试 Codex',exact:true}).click();
   await get('.crm-provider').getByText('Codex · 已通过合成连接测试',{exact:true}).waitFor();
   await service('Antigravity CLI').getByText(/本设备所选/).waitFor();
   assert.deepEqual(calls.at(-1),{p:'/api/v1/intake/providers/codex/probe',body:{}});
   assert.equal(await get('.crm-provider select').inputValue(),'antigravity');
   assert.equal(await page.evaluate(()=>localStorage.getItem('crm.v1.provider')),'antigravity');
   for(const [mode,label] of [['busy','处理中'],['offline','离线']]){
     state=mode;
     await get('.crm-provider').getByRole('button',{name:'刷新状态'}).click();
     await service('Codex').getByText(label,{exact:true}).waitFor();
     assert.equal(await service('Codex').getByRole('button').count(),0);
   }
   assert.deepEqual(problems,[]);
   console.log('PASS',width,height,'availability, retry, changed source, chat, provider selection and isolated service probe');
 } finally{await page.close();}
}
(async()=>{
  const b=await chromium.launch({executablePath:process.env.CHROMIUM});
  try {
    console.log(new Date().toISOString(),'Chromium',b.version());
    for(const [w,h] of [[390,844],[1280,800],[320,640]])await test(b,w,h);
  }finally{await b.close();}
})();
