// From the repository root with Playwright on NODE_PATH. All responses are synthetic.
const assert=require('node:assert/strict');
const {resolve}=require('node:path');
const {chromium}=require('playwright');
const dist=resolve(process.env.WEB_DIST||'packages/web/dist');
const now='2026-12-12T01:00:00Z';
const overdue='2026-10-31'; // 45 days before the fixed browser time
const events=['周四场','周六场'].map((name,index)=>({name,status:'active',campaign_id:'event'+index,
  event_date:index?'2026-12-19':'2026-12-17T06:00:00Z',attendance:null,reply:null,related:true}));
const clients=['甲','乙'].map((name,id)=>({customer_id:'c'+id,selection_id:'s'+id,name:'合成'+name,phone_last4:'123'+id,expires_at:now}));
const brief=person=>({...person,last_attempt:null,last_contact:null,coverage:'合成摘要',restriction:null,read_at:now,
  campaigns:events,followups:[{title:'原待办',id:'prior',name:person.name,selection_id:person.selection_id,due_at:'2026-12-13',action_type:'call'}]});
const connection={id:'codex',label:'Codex',auth:'oauth',configured:true,mode:'off',max_mode:'propose',last_seen:null};
const settings={connections:[connection],endpoint:'https://localhost/mcp',workflow:{label:'合成工作流',configured:true}};

async function verify(browser,width,height) {
  const page=await browser.newPage({viewport:{width,height},locale:'zh-CN',timezoneId:'Asia/Shanghai',
    hasTouch:width<768,serviceWorkers:'block'});
  await page.clock.setFixedTime(new Date('2026-12-15T01:00:00Z'));
  const errors=[],calls=[];
  let proposal,access=settings;
  page.setDefaultTimeout(4500);
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    // Simulate a server that completes an obsolete request even after abort.
    const fetch=window.fetch;
    window.fetch=async(url,init)=>{
      if(/assistant\/route|assistant\/find_customers/.test(url)&&init?.body?.includes('迟到')){
        const response=await fetch(url,{...init,signal:undefined});
        await new Promise(resolve=>{window.finishLate=()=>{delete window.finishLate;resolve()}});
        return response;
      }
      return fetch(url,init);
    };
  });
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname;
    const json=value=>route.fulfill({json:value});
    const block=()=>{errors.push(req.method()+' '+p);return route.abort()};
    if(url.origin!=='https://localhost')return block();
    if(p==='/classic.html'&&req.method()==='GET')return route.fulfill({status:404,body:'Classic build absent from isolated web test'});
    if(!p.startsWith('/api/'))return req.method()==='GET'?route.fulfill({path:resolve(dist,p==='/'?'index.html':'.'+p)}):block();
    const body=req.postDataJSON();
    const name=p.replace('/api/v1/assistant/','');
    if(req.method()==='POST'){
      calls.push([name,body]);
      if(name==='route'){
        assert.equal(body.provider,'codex');
        if(body.due_context){
          assert.deepEqual(Object.keys(body).sort(),['due_context','provider','text']);
          const result={kind:'due',...body.due_context};
          if(body.text==='只看城南')return json({...result,address_query:'城南'});
          if(body.text==='再排除暂停电话的')return json({...result,exclude_paused:true});
          if(body.text==='只看明天回电')return json({...result,action_type:'call',from:'2026-12-16',through:'2026-12-16'});
          return json({kind:'clarify',question:'未识别这项条件，请补充日期。'});
        }
        if(body.text==='下周要联系哪些人')return json({kind:'due',from:'2026-12-21',through:'2026-12-27'});
        if(body.text==='合成甲说周四答应来，周六待定，明天回电。')
          return json({kind:'follow',query:'合成甲',suggestion:{text:body.text,outcome:'connected',
            replies:[{event:'周四',reply:'accepted'},{event:'周六',reply:'tentative'}],next:{kind:'new',title:'回电',due_at:'2026-12-16'}}});
        return json({kind:'clarify',question:'不应显示的旧回答'});
      }
      if(name==='find_customers'){
        const items=clients.filter(row=>body.customer_id?body.customer_id===row.customer_id:row.name.includes(body.query)||body.query==='查询迟到');
        return json({total:items.length,items});
      }
      if(name==='customer_brief')return json(brief(clients.find(row=>row.selection_id===body.selection_id)));
      if(name==='open_followups')return json({total:1,items:brief(clients[0]).followups.map(row=>({...row,due_at:body.from}))});
      if(name==='interpret')return json({text:body.text,outcome:'connected',replies:[
        {event:'周四',reply:'accepted'},{event:'周六',reply:'tentative'}],next:{kind:'new',title:'回电',due_at:'2026-12-13'}});
      if(name==='workflow')return json({draft:'人工待阅建议'});
      if(name==='propose_followup'){
        const {selection_id,request_id,...plan}=body;
        proposal={proposal_id:'id',connection:'保顾助手',original:plan,plan,customer_id:'c0',customer_name:'合成甲',created_at:now,
          expires_at:now,revision:1,status:'pending',message:'合成建议',results:[]};
        return json(proposal);
      }
      if(name==='proposals/id/preview'){
        proposal={...proposal,status:'ready',revision:proposal.revision+1,brief:brief(clients[0]),plan:body.edit??proposal.plan};
        return json(proposal);
      }
      if(name==='proposals/id/confirm'){
        proposal={...proposal,brief:undefined,status:'verified',message:'合成回执',results:[{kind:'call',status:'verified',message:'已读回原通话'}]};
        return json(proposal);
      }
      if(name==='connections/codex'){
        access={...access,connections:[{...connection,mode:body.mode}]};
        return json(access);
      }
      return block();
    }
    if(req.method()!=='GET')return block();
    if(name==='connections')return json(access);
    if(name==='proposals')return json({proposals:proposal?[proposal]:[]});
    if(p==='/api/v1/workspace/stats')return json({stats:{total_customers:2}});
    if(p==='/api/v1/followups')return json([{status:'open',due_at:overdue,action_type:'call'}]);
    if(name==='pending-count')return json({count:1,by_source:{internal:1,external:0}});
    if(p==='/api/v1/intake/providers')return json({default_provider:'codex',
      providers:[{id:'codex',label:'Codex CLI',configured:true,verified:true,worker_status:'online'}]});
    if(p==='/api/v1/screenings'||p==='/api/v1/apple-deliveries')return json({items:[]});
    if(/\/(staging|sync\/conflicts|kjgx\/jobs)$/.test(p))return json([]);
    if(p==='/api/v1/google/status')return json({write_gates:{},configured:false});
    if(/\/status$/.test(p))return json({});
    return block();
  });
  const get=sel=>page.locator(sel);
  const button=name=>page.getByRole('button',{name,exact:true});
  const dialog=get('dialog.workflow-panel[open]');
  const label=name=>dialog.getByLabel(name,{exact:true});
  const click=name=>button(name).click();
  const capture=async name=>{
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0,name);
    if(await dialog.count())assert.ok(await dialog.locator('.workflow-content').evaluate(el=>el.scrollWidth<=el.clientWidth),name);
    if(await dialog.count()){
      const view=await dialog.innerText();
      assert.doesNotMatch(view,/\d{4}-\d{2}-\d{2}T\d{2}:/);
    }
    if(process.env.EVIDENCE_DIR)await page.screenshot({path:resolve(process.env.EVIDENCE_DIR,width+'-'+name+'.png'),animations:'disabled'});
  };
  const late=async(field,text)=>{
    await field.fill('查询迟到');
    await field.press('Enter');
    await page.waitForFunction(()=>!!window.finishLate);
    await field.fill(text);
    await page.evaluate(()=>window.finishLate());
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    assert.equal(await field.inputValue(),text);
    assert.equal(await get('.today-query-result,.agent-thread .agent-message,.assistant-option').count(),0);
  };
  const nav=async name=>{
    if(width<768)await get('.ac-mobile-sidebar-toggle').click();
    await get('.ac-sidebar-item').filter({hasText:name}).first().click();
  };
  try {
    await page.goto('https://localhost/');
    const input=get('.today-composer textarea');
    await page.getByText('保顾 Agent · 可用',{exact:true}).first().waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(),/手动整理/);
    await late(input,'改成乙');
    await input.fill('');
    await click('快捷聊天');
    const chat=get('.agent-chat textarea');
    await get('.agent-chat').getByText('保顾 Agent · 可用',{exact:true}).waitFor();
    await late(chat,'乙的草稿');
    await click('在助手中继续');
    await get('.agent-chat').waitFor({state:'hidden'});
    assert.equal(await input.inputValue(),'乙的草稿');
    await input.fill('');
    await page.getByText('保顾助手 1 · 外部助手 0').waitFor();
    await capture('assistant');
    await page.getByRole('button',{name:/逾期 1 项/}).click();
    await dialog.locator('.assistant-option').waitFor();
    assert.equal(await label('从').inputValue(),overdue);
    await click('关闭面板');
    await dialog.waitFor({state:'hidden'});
    await click('查客户');
    const search=label('姓名或手机尾号');
    await late(search,'合成');
    await search.press('Enter');
    await dialog.getByText('合成甲',{exact:true}).click();
    await dialog.getByText('最近一次电话记录').waitFor();
    assert.ok((await dialog.innerText()).includes('2026-12-17 14:00'));
    await capture('brief');
    await dialog.getByRole('button',{name:'整理跟进'}).click();
    const source=label('跟进原话 · 可用键盘听写');
    await source.fill('已接通，周四明确说来，周六待定，明天回电。');
    await click('切换客户');
    await search.fill('乙');
    await search.press('Enter');
    await dialog.getByText('合成乙',{exact:true}).click();
    await dialog.getByRole('button',{name:'整理跟进'}).click();
    assert.equal(await source.inputValue(),'');
    await source.fill('乙的独立记录');
    await click('关闭面板');
    await dialog.waitFor({state:'hidden'});
    await click('换客户');
    await search.fill('甲');
    await search.press('Enter');
    await dialog.getByText('合成甲',{exact:true}).click();
    await dialog.getByRole('button',{name:'继续跟进草稿'}).click();
    assert.ok((await source.inputValue()).includes('周四'));
    await click('用 Dify 整理脱敏片段');
    await label('脱敏片段').fill('片段一');
    await label('已核对脱敏片段，同意发给 Dify').check();
    await label('脱敏片段').fill('片段二');
    assert.equal(await button('发送至 Dify 整理').isDisabled(),true);
    await label('已核对脱敏片段，同意发给 Dify').check();
    await click('发送至 Dify 整理');
    await button('追加到本地草稿').waitFor();
    assert.deepEqual(calls.find(([name])=>name==='workflow')[1],{text:'片段二',confirmed:true});
    await click('收起 Dify 工作流');
    await click('交给 Agent 整理');
    const select=name=>dialog.getByRole('combobox',{name,exact:true});
    await dialog.getByText('已匹配 2 场活动，请核对各场答复。').waitFor();
    assert.equal(await select('通话结果').inputValue(),'connected');
    assert.equal(await select('下一步').inputValue(),'existing');
    assert.equal(await select('原待办').inputValue(),'prior');
    assert.equal(await button('生成核对预览').isDisabled(),true);
    await label('实际通话时间 · 北京时间').fill('2026-12-12T09:00');
    await dialog.getByText('通话日期已变，请按实际通话日期重新整理。').waitFor();
    assert.equal(await button('生成核对预览').isDisabled(),true);
    await click('重新整理');
    await select('周四 · 明确答应').selectOption('event0');
    await select('周六 · 待定').selectOption('event1');
    assert.equal(calls.filter(([name])=>name==='interpret').at(-1)[1].provider,'codex');
    assert.equal(calls.filter(([name])=>name==='interpret').at(-1)[1].occurred_at,'2026-12-12T09:00:00+08:00');
    await capture('proposal-draft');
    await click('生成核对预览');
    await button('确认写入 CRM').waitFor();
    assert.equal(await button('确认写入 CRM').isDisabled(),true);
    assert.equal(calls.filter(([name])=>name.endsWith('/confirm')).length,0);
    const proposed=calls.find(([name])=>name==='propose_followup')[1];
    assert.equal(proposed.selection_id,'s0');
    assert.equal(proposed.members.length,2);
    assert.deepEqual(proposed.next,{kind:'existing',id:'prior'});
    await capture('preview');
    await click('修改');
    await label('跟进内容').fill('已核对');
    await click('重新预览');
    await label('已核对客户、原话及变更，只更新 CRM').check();
    await click('确认写入 CRM');
    await dialog.getByText(/已读回原通话/).waitFor();
    assert.ok((await dialog.innerText()).includes('周四场'));
    assert.deepEqual(calls.filter(([name])=>name.endsWith('/confirm')),[['proposals/id/confirm',{revision:3,confirmed:true}]]);
    await click('完成');
    const previous=calls.filter(([name])=>name==='interpret').length;
    const phrase='合成甲说周四答应来，周六待定，明天回电。';
    await input.fill(phrase);
    await page.getByText(/Codex CLI 将在云端处理本次文字/).waitFor();
    await click('整理跟进');
    await dialog.getByText('Agent 已整理 · 待核对').waitFor();
    assert.equal(await source.inputValue(),phrase);
    assert.equal(await input.inputValue(),'');
    assert.equal(await label('计划日期').inputValue(),'2026-12-16');
    assert.equal(calls.filter(([name])=>name==='interpret').length,previous);
    assert.equal(calls.filter(([name])=>name.endsWith('/confirm')).length,1);
    await click('关闭面板');
    await dialog.waitFor({state:'hidden'});
    await input.fill('下周要联系哪些人');
    await input.press('Enter');
    const refinement=label('在现有条件上追问');
    for(const prompt of ['只看城南','再排除暂停电话的']){
      await dialog.locator('.assistant-option').waitFor();
      await refinement.fill(prompt);await refinement.press('Enter');
    }
    await dialog.locator('.assistant-option').waitFor();
    const filters=calls.filter(([name])=>name==='open_followups').slice(1).map(row=>row[1]);
    assert.equal(filters.length,3);
    assert.deepEqual(filters[2],{...filters[0],address_query:'城南',exclude_paused:true});
    await capture('refined');
    await refinement.fill('只看明天回电');
    await refinement.press('Enter');
    await dialog.locator('.assistant-option').waitFor();
    const tomorrow=calls.filter(([name])=>name==='open_followups').at(-1)[1];
    assert.equal(tomorrow.from,tomorrow.through);
    assert.deepEqual(tomorrow,{...filters[2],from:tomorrow.from,through:tomorrow.through,action_type:'call'});
    await refinement.fill('只看上月生日');
    await refinement.press('Enter');
    await dialog.getByText(/未识别这项条件/).waitFor();
    assert.equal(calls.filter(([name])=>name==='open_followups').length,5);
    await click('关闭面板');
    await dialog.waitFor({state:'hidden'});
    await nav('待核对');
    await get('.inbox-filters button').filter({hasText:'外部建议'}).click();
    await get('.inbox-record summary').filter({hasText:'合成甲'}).click();
    await button('查看处理结果').waitFor();
    await capture('inbox');
    await nav('设置');
    await get('.ac-settings-nav-scroll button').filter({hasText:'外部助手'}).click();
    const mode=page.getByLabel('Codex 访问权限');
    await mode.waitFor();
    assert.equal(await mode.locator('[value=propose]').isDisabled(),true);
    for(const value of ['read','propose','off']){
      await mode.selectOption(value);
      await click('应用');
      await page.waitForFunction(()=>document.querySelector('.assistant-access button')?.disabled&&!document.querySelector('.assistant-access select')?.disabled);
    }
    await capture('connections');
    assert.deepEqual(calls.filter(([name])=>name==='connections/codex').map(row=>row[1].mode),['read','propose','off']);
    // A new workspace in the same tab must not retain the selected person or the second customer's draft.
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent('crm:session-ended')));
    await input.waitFor();
    assert.equal(await input.inputValue(),'');
    assert.equal(await get('.assistant-tools').getByText(/合成/).count(),0);
    await click('查客户');
    await search.fill('乙');
    await search.press('Enter');
    await dialog.getByText('合成乙',{exact:true}).click();
    await dialog.getByRole('button',{name:'整理跟进'}).click();
    assert.equal(await source.inputValue(),'');
    assert.deepEqual(errors,[]);
    console.log(width+'x'+height,'assistant verified',calls.length,'intercepted requests');
  } catch(e) {
    console.error(width,errors,await page.locator('body').innerText().then(s=>s.slice(-700)));
    throw e;
  } finally {await page.close()}
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM});
  try {
    console.log(new Date().toISOString(),browser.version(),dist);
    await Promise.all([[390,844],[1126,701]].map(([width,height])=>verify(browser,width,height)));
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
