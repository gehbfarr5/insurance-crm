// Run from repository root after pnpm build. Supply Playwright via NODE_PATH.
// All HTTP goes to Fastify inject. Replace only the OS tel: sink before loading JS.
const {chromium}=require('playwright');
const {resolve}=require('node:path');
const {readFileSync}=require('node:fs');
for (const key of Object.keys(process.env)) {
  if (/^(ICLOUD_|GOOGLE_|PYICLOUD_|CRM_|KJGX_|AGENT_ACCESS_KEYS_JSON|DATABASE_URL)/.test(key))
    throw Error('Use a clean test environment without ' + key);
}
const assert=require('node:assert/strict');
const ui=resolve(process.env.WEB_DIST||'packages/web/dist');
const nav=(page,name)=>page.locator('.ac-sidebar-item[aria-label="'+name+'"]').click();
const btn=(page,name)=>page.getByRole('button',{name,exact:true});
const row=(page,c)=>page.locator('[data-customer-id="'+c.id+'"]');
const current=(page,c)=>page.locator('[data-current=true][data-customer-id="'+c.id+'"]:visible').waitFor();
const profile=(page,c)=>page.locator('.ac-split-topbar').getByText(c.name,{exact:true}).waitFor();
const log=(...s)=>console.log(new Date().toISOString(),...s);

async function run(scenario){
  const {buildApp}=await import(resolve('packages/server/dist/app.js'));
  const h=await buildApp({storage:'memory',authMode:'dev',logger:false,remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0});
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM,headless:true});
  try{
    const actor={actorId:'human_web',actorType:'human',crmOnly:true};
    for(let i=0;i<100;i++)await h.store.createCustomer({name:'模拟续作'+String(i+1).padStart(3,'0'),
      primary_phone:'1000000'+String(i+1).padStart(4,'0'),source_type:'manual'},actor);
    const get=async url=>(await h.app.inject({method:'GET',url:'/api/v1/'+url})).json();
    const first=await get('desk/customers?query=模拟续作&limit=50');
    const id=crypto.randomUUID(), name='百人合成快照';
    const result=await h.app.inject({method:'POST',url:'/api/v1/screenings',payload:{
      id,name,filters:{query:'模拟续作'},selection_key:first.selection_key}});
    assert.equal(result.json().count,100,result.body);
    const members=[];
    for(const offset of [0,50])members.push(...(await get('screenings/'+id+'/customers?positions=original&offset='+offset+'&limit=50')).items);
    assert.equal(members.length,100);
    const list={screening:{id,name},offset:0,filters:{view:'all',query:'模拟续作',gender:'',minAge:'',maxAge:'',minWan:'',maxWan:'',
      address:'',callFilter:'all',sortBy:'premium',sortDir:'asc'}};
    const files=readFileSync(resolve(ui,'index.html'),'utf8');
    const asset=files.match(/assets\/index-[\w-]+\.js/)[0];
    const index=readFileSync(resolve(ui,asset),'utf8');
    const sink='window.location.href="tel:"+';
    assert.equal(index.split(sink).length,2,'必须先隔离系统拨号');
    const mock=index.replace(sink,'window.__dial="tel:"+');
    log('Chromium',browser.version(),asset,'synthetic saved list',members.length);
    {
      if(scenario==='lists'){
        const other=await get('desk/customers?query=模拟续作09&limit=50');
        const saved=await h.app.inject({method:'POST',url:'/api/v1/screenings',payload:{
          id:crypto.randomUUID(),name:'另存十人',filters:{query:'模拟续作09'},selection_key:other.selection_key}});
        assert.equal(saved.json().count,10);
      }
      if(scenario==='boundary'){
        await h.store.deleteCustomer(members[50].id,actor);
        await h.store.updateCustomer(members[51].id,{expected_version:members[51].version,tags:['暂停电话']},actor);
        await h.store.updateCustomer(members[52].id,{expected_version:members[52].version,primary_phone:'10000000400'},actor);
      }
      if(scenario==='reviewcancel'){
        await h.store.updateCustomer(members[0].id,{expected_version:members[0].version,primary_phone:'10000000400'},actor);
      }
      const attempts=[];
      let settled;
      const arrived=new Promise(r=>settled=r);
      const mobile=scenario==='mobile';
      const ctx=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1126,height:701},hasTouch:mobile,serviceWorkers:'block',locale:'zh-CN',timezoneId:'Asia/Shanghai'});
      let holdId=null, release, started;
      const errors=[];
      try{
        await ctx.route('**/*',async route=>{
          const req=route.request(),u=new URL(req.url());
          if(u.origin!=='https://localhost'){errors.push('non-local request');return route.abort()}
          if(u.pathname==='/'+asset)return route.fulfill({body:mock,contentType:'text/javascript'});
          if(!u.pathname.startsWith('/api/'))return route.fulfill({path:resolve(ui,'.'+(u.pathname==='/'?'/index.html':u.pathname))});
          const held=holdId && u.pathname==='/api/v1/customers/'+holdId;
          if(held){holdId=null;started();await new Promise(r=>release=r)}
          const confirm=u.pathname.endsWith('/call-results');
          if(confirm){
            attempts.push(req.postDataJSON());
            if(scenario==='offline' && attempts.length===1)return route.abort('internetdisconnected');
          }
          const res=await h.app.inject({method:req.method(),url:u.pathname+u.search,headers:req.headers(),payload:req.postDataBuffer()??undefined});
          if(confirm && scenario==='lost' && attempts.length===1)return route.abort('failed');
          const headers={...res.headers};delete headers['content-length'];
          await route.fulfill({status:res.statusCode,headers:Object.fromEntries(Object.entries(headers).map(([k,v])=>[k,String(v)])),body:res.rawPayload});
          if(held)settled();
        });
        const page=await ctx.newPage();
        page.setDefaultTimeout(4500);
        page.on('pageerror',e=>errors.push(e.message));
        await page.addInitScript(origin=>{
          if(!sessionStorage.getItem('crm.v2.lastDesk'))sessionStorage.setItem('crm.v2.lastDesk',JSON.stringify(origin));
        },list);
        await page.goto('https://localhost/');
        if(mobile)await page.locator('.ac-mobile-sidebar-toggle:visible').tap();
        await nav(page,'客户');
        await row(page,members[0]).waitFor();
        const open=async n=>{
          await row(page,members[n-1]).locator('.desk-customer-name').click();
          await profile(page,members[n-1]);
        };
        const record=async n=>{
          await row(page,members[n-1]).getByRole('button',{name:'未接',exact:true}).click();
          await btn(page,'保存并下一位').click();
        };
        if(scenario==='reviewcancel'){
          const dial=row(page,members[0]).getByTitle('号码已变，请核对后拨号');
          let confirmations=0;
          page.on('dialog', dialog=>++confirmations===1?dialog.accept():dialog.dismiss());
          const blocked=new Promise(r=>started=r);
          holdId=members[0].id;
          await dial.click();
          await Promise.race([blocked,new Promise((_,reject)=>setTimeout(()=>reject(Error('查号未开始')),3000))]);
          await dial.press('Enter');
          assert.equal(confirmations,2);
          release();
          await Promise.race([arrived,new Promise((_,reject)=>setTimeout(()=>reject(Error('查号未释放')),3000))]);
          assert.equal(await page.evaluate(()=>window.__dial),undefined);
          assert.equal(await page.evaluate(()=>sessionStorage.getItem('crm.v1.pendingCall')),null);
        }else if(scenario==='09'){
          await open(50);
          const forward=btn(page,'下一位客户');
          assert.ok(await forward.isEnabled(),'第 50 位必须可以翻至第 51 位');
          await forward.click();await profile(page,members[50]);
          await btn(page,'上一位客户').click();await profile(page,members[49]);
          await page.keyboard.press('Escape');
          await current(page,members[49]);
        }else if(scenario==='07'){
          await row(page,members[37]).getByRole('button',{name:'未接',exact:true}).click();
          await btn(page,'收起并稍后补录').click();
          await btn(page,'返回实时筛选').click();
          await nav(page,'待核对');
          await btn(page,'继续补录').click();
          await btn(page,'保存并下一位').click();
          await current(page,members[38]);
          const origin=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('crm.v2.lastDesk')));
          assert.deepEqual(origin,list);
          await nav(page,'待核对');await nav(page,'客户');
          await current(page,members[38]);
          assert.equal((await h.store.getCustomer360(members[37].id)).interactions.length,1);
        }else if(scenario==='lists'){
          await row(page,members[37]).getByRole('button',{name:'未接',exact:true}).click();
          await btn(page,'收起并稍后补录').click();
          await btn(page,'已存名单').click();
          await btn(page,'另存十人 · 10 位').click();
          await row(page,members[89]).waitFor();
          await open(90);
          await btn(page,'下一位客户').click();
          await profile(page,members[90]);
          await page.keyboard.press('Escape');
          await current(page,members[90]);
          await nav(page,'待核对');
          await btn(page,'继续补录').click();
          await btn(page,'保存并下一位').click();
          await current(page,members[38]);
          assert.deepEqual(await page.evaluate(()=>JSON.parse(sessionStorage.getItem('crm.v2.lastDesk'))),list);
          assert.equal((await h.store.getCustomer360(members[37].id)).interactions.length,1);
          assert.equal((await h.store.getCustomer360(members[90].id)).interactions.length,0);
        }else if(scenario==='mobile'){
          await row(page,members[49]).getByRole('button',{name:'未接',exact:true}).tap();
          await btn(page,'保存并下一位').tap();
          await current(page,members[50]);
          assert.equal((await h.store.getCustomer360(members[49].id)).interactions.length,1);
          assert.equal((await h.store.getCustomer360(members[50].id)).interactions.length,0);
        }else if(scenario==='boundary'){
          await record(50);
          await current(page,members[53]);
          assert.equal((await h.store.getCustomer360(members[49].id)).interactions.length,1);
          assert.deepEqual(await page.evaluate(()=>JSON.parse(sessionStorage.getItem('crm.v2.lastDesk'))),{...list,offset:50});
        }else if(scenario==='offline'||scenario==='lost'){
          await record(15);
          await btn(page,'按原编号核对并下一位').waitFor();
          assert.equal((await h.store.getCustomer360(members[14].id)).interactions.length,scenario==='lost'?1:0);
          await page.reload();
          await btn(page,'按原编号核对并下一位').click();
          await current(page,members[15]);
          assert.equal(attempts.length,2);
          assert.ok(attempts[0].request_id);
          assert.deepEqual(attempts[1],attempts[0]);
          assert.equal((await h.store.getCustomer360(members[14].id)).interactions.length,1);
          assert.equal(await page.evaluate(()=>sessionStorage.getItem('crm.v1.pendingCall')),null);
        }else if(scenario==='01'||scenario==='background'){
          await open(1);
          await page.waitForLoadState('networkidle');
          const blocked=new Promise(r=>started=r);
          holdId=members[0].id;
          await page.locator('.ac-split-detail [title="点击直接拨号"]').click();
          await Promise.race([blocked,new Promise((_,reject)=>setTimeout(()=>reject(Error('查号未开始')),3000))]);
          if(scenario==='01'){
            await btn(page,'下一位客户').click();await profile(page,members[1]);
          }else{
            await page.evaluate(()=>{window.dispatchEvent(new Event('pagehide'));window.dispatchEvent(new Event('pageshow'))});
          }
          release();
          await Promise.race([arrived,new Promise((_,reject)=>setTimeout(()=>reject(Error('查号未释放')),3000))]);
          await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
          assert.equal(await page.evaluate(()=>window.__dial),undefined);
          assert.equal(await page.evaluate(()=>sessionStorage.getItem('crm.v1.pendingCall')),null);
          if(scenario==='background'){await btn(page,'下一位客户').click();await profile(page,members[1])}
          await page.locator('.ac-split-detail [title="点击直接拨号"]').click();
          await page.waitForFunction(()=>Boolean(window.__dial));
          assert.equal(await page.evaluate(()=>window.__dial),'tel:'+members[1].primary_phone);
          await page.evaluate(()=>{window.dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('pageshow'))});
          await btn(page,'未拨出／跳过').click();
          assert.equal((await h.store.getCustomer360(members[1].id)).interactions.length,0);
        }else if(scenario==='100'){
          const timings=[];
          for(let n=1;n<=100;n++){
            if(n===11){await page.reload();await nav(page,'客户');await current(page,members[n-1])}
            const start=performance.now();
            await record(n);
            if(n!==100)await current(page,members[n]);
            else await page.locator('dialog.v2-call').waitFor({state:'hidden'});
            timings.push(Math.round(performance.now()-start));
            if(n%20===0)log('progress',n);
          }
          for(const m of members)assert.equal((await h.store.getCustomer360(m.id)).interactions.length,1);
          assert.equal(await page.evaluate(()=>sessionStorage.getItem('crm.v1.pendingCall')),null);
          log('ms including both clicks and waiting for next focus',JSON.stringify(timings));
        }else throw Error('Unknown scenario '+scenario);
        if(scenario!=='01'&&scenario!=='background')assert.equal(await page.evaluate(()=>window.__dial),undefined);
        assert.deepEqual(errors,[]);
        log(scenario,'PASS');
      }catch(e){log(scenario,'FAIL',e.message,errors);throw e}
      finally{release?.();await ctx.close()}
    }

  }finally{await browser.close();await h.close()}
}
async function main(){
  const cases=process.argv.slice(2);
  for(const scenario of (cases.length?cases:['01','07','09','background','boundary','lists','mobile','offline','lost','100'])){
    await run(scenario);
  }
}
main().catch(e=>{console.error(e);process.exitCode=1});
