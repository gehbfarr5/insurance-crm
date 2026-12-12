// From repo root with a built web + server and Playwright in NODE_PATH.
// No network listener, browser profile, credentials, external sync or real telephone.
const assert = require('node:assert/strict');
const {readFileSync, mkdirSync, existsSync} = require('node:fs');
const {resolve} = require('node:path');
const {chromium, webkit} = require('playwright');
const engine = process.env.ENGINE || 'chromium';
assert.ok(['chromium', 'webkit'].includes(engine));
const web = resolve(process.env.WEB_DIST || 'packages/web/dist');
const evidence = process.env.EVIDENCE_DIR;
const asset = readFileSync(resolve(web,'index.html'),'utf8').match(/assets\/index-[\w-]+\.js/)[0];

async function exercise(browser, app, width) {
  const mobile = width < 768;
  const ctx = await browser.newContext({viewport:{width, height:mobile?844:701}, hasTouch:mobile,
    locale:'zh-CN', timezoneId:'Asia/Shanghai', serviceWorkers:'block'});
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  const button = name => page.getByRole('button',{name,exact:true});
  const loc = selector => page.locator(selector);
  const bar = loc('.crm-bar');
  const visible = async selector => loc(selector).first().waitFor();
  const shot = async name => {
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(340);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth - innerWidth),0,name);
    if (evidence) await page.screenshot({path:resolve(evidence,width+'-'+name+'.png')});
  };
  const sidebar = async label => {
    if (mobile) await loc('.ac-mobile-sidebar-toggle').click();
    await loc(label==='设置' ? '.ac-sidebar-footer button' : '.ac-sidebar-item[aria-label="'+label+'"]').click();
  };
  const back = async label => {
    const link = loc('.ac-back-link:visible');
    await link.filter({hasText:label}).waitFor();
    assert.equal(await link.innerText(),label);
    assert.ok(await link.evaluate((el,small)=>{
      const css = getComputedStyle(el);
      return css.backgroundColor === 'rgba(0, 0, 0, 0)' && css.boxShadow === 'none' &&
        css.borderTopWidth==='0px' && el.getBoundingClientRect().height >= (small?40:28);
    },mobile), 'plain text navigation with adequate target: '+label);
    await link.click();
  };
  const search = async term => {
    await bar.getByRole('button',{name:'搜索',exact:true}).click();
    const input = page.getByRole('combobox',{name:'搜索客户、名单、平台会和待办'});
    await input.fill(term);
    await page.getByRole('option',{name:new RegExp(term,'i')}).first().waitFor();
    return input;
  };
  page.on('pageerror',e=>errors.push(e.message));
  let failProfile = false;
  await page.route('**/*',async route=>{
    const req = route.request(), u = new URL(req.url());
    if(u.origin!=='https://localhost'){errors.push('non-local request');return route.abort()}
    if (u.pathname==='/classic.html' && !existsSync(resolve(web,'classic.html'))) {
      return route.fulfill({path:resolve(web,'index.html')});
    }
    if(!u.pathname.startsWith('/api/'))return route.fulfill({path:resolve(web,'.'+(u.pathname==='/'?'/index.html':u.pathname))});
    if(failProfile && /\/v1\/customers\/[^/]+$/.test(u.pathname)){
      failProfile=false;
      return route.fulfill({status:503,json:{error:'模拟档案读取失败'}});
    }
    const res=await app.inject({method:req.method(),url:u.pathname+u.search,headers:req.headers(),payload:req.postDataBuffer()??undefined});
    const headers={...res.headers};delete headers['content-length'];
    await route.fulfill({status:res.statusCode,headers:Object.fromEntries(Object.entries(headers).map(([k,v])=>[k,String(v)])),body:res.rawPayload});
  });
  try {
    await page.goto('https://localhost/');
    await button('筛客户').click();
    await visible('.desk-customer-name');
    await shot('01-screen');
    assert.equal(await loc('.crm-desk-header').getByText(/返回/).count(),0);
    assert.equal(await bar.getByText('返回助手',{exact:true}).count(),1);
    const filter=loc('.crm-desk-filter-tools input[type=search]');
    await filter.fill('苏晚晴');
    await page.waitForFunction(()=>document.querySelectorAll('[data-customer-id]').length===1);
    const row = loc('.desk-customer-name:visible').first();
    await row.click();
    await visible('.ac-split-topbar');
    await shot('02-profile');
    await loc('.ac-split-topbar').getByText('查看空档').click();
    await visible('.ac-bar-current:text-is("工作日历")');
    await shot('03-availability');
    await back('返回客户档案');
    await visible('.ac-split-topbar');
    await back('返回客户列表');
    await row.waitFor();
    assert.equal(await filter.inputValue(),'苏晚晴');
    await page.waitForFunction(()=>document.activeElement?.matches('.desk-customer-name'));
    await back('返回助手');
    await button('筛客户').waitFor();

    // The sidebar is a peer switch. No artificial return path should appear.
    await sidebar('客户');
    await row.waitFor();
    assert.equal(await bar.locator('.ac-back-link').count(),0);
    await filter.fill('');
    await page.waitForFunction(()=>document.querySelectorAll('[data-customer-id]').length>1);
    if(mobile) {
      await loc('.ac-mobile-sidebar-toggle').click();
      await loc('.ac-sidebar-item[aria-label="全局搜索"]').click();
      await visible('dialog.v2-command[open]');
      await page.keyboard.press('Escape');
      await page.waitForFunction(()=>document.activeElement?.matches('.ac-mobile-sidebar-toggle,.crm-bar [aria-label="搜索"]'));
    }
    const quick = await search('icloud');
    await quick.press('Escape');
    await loc('dialog.v2-command').waitFor({state:'hidden'});
    await sidebar('助手');
    const term = await search('林致远');
    failProfile=true;
    await term.press('Enter');
    await visible('.crm-desk [role="alert"]');
    assert.equal(await row.isVisible(),false,'no old list under profile errors');
    await shot('04-retry');
    await loc('.crm-desk [role="alert"] button').click();
    await visible('.ac-split-topbar');
    assert.equal(await button('下一位客户').count(),0);
    await shot('05-direct');
    await loc('.ac-split-topbar').getByText('记通话').click();
    await visible('dialog[open]');
    assert.doesNotMatch(await loc('dialog[open]').innerText(),/并下一位/);
    await shot('06-call');
    await button('未拨出／跳过').click();
    await loc('dialog[open]').waitFor({state:'hidden'});
    if (!mobile) {
      await loc('.ac-bar-parent button').click();
      await row.waitFor();
      await back('返回助手');
    } else await back('返回助手');
    await button('筛客户').waitFor();

    await sidebar('平台会');
    await loc('.campaigns-archive button').first().click();
    await visible('.ac-bar-current:text-is("活动详情")');
    const member=loc('.roster-list .crm-link').first();
    await member.click();
    await visible('.ac-split-topbar');
    await back('返回活动详情');
    await member.waitFor();
    await back('返回平台会');
    await visible('.ac-bar-current:text-is("平台会")');
    await shot('07-campaign');
    await sidebar('待核对');
    await loc('.inbox-filters button').filter({hasText:'资料冲突'}).click();
    await loc('.inbox-record:visible summary').first().click();
    await loc('.inbox-record[open]').getByText('查看客户档案').first().click();
    await visible('.ac-split-topbar');
    await back('返回待核对');
    await visible('.inbox-record[open]:visible');
    assert.match(await loc('.inbox-filters [aria-pressed=true]').innerText(),/资料冲突/);
    await shot('08-inbox');
    await sidebar('设置');
    await visible('.ac-settings-shell');
    const settingsSearch = page.getByLabel('快速搜索设置');
    await settingsSearch.fill('没有此设置');
    await button('清空搜索').click();
    assert.equal(await settingsSearch.inputValue(),'');
    await shot('09-settings');
    await back('返回待核对');
    await visible('.review-inbox');

    await sidebar('今日');
    await button('完整日历').click();
    await visible('.ac-bar-current:text-is("工作日历")');
    await back('返回今日');
    await button('完整日历').waitFor();
    await sidebar('待办');
    await button('新建待办').click();
    await visible('dialog.workflow-panel[open]');
    await page.goBack();
    await loc('dialog.workflow-panel[open]').waitFor({state:'hidden'});
    assert.equal(await loc('.ac-bar-current:visible').innerText(),'全部待办');
    await shot('10-tasks');
    await page.goBack();
    await button('完整日历').waitFor();
    await bar.getByRole('button',{name:'搜索',exact:true}).click();
    await visible('dialog.v2-command[open]');
    await page.goForward();
    await loc('dialog.v2-command[open]').waitFor({state:'hidden'});
    await button('完整日历').waitFor();
    await sidebar('工作备忘');
    await visible('.ac-bar-current:text-is("工作备忘")');
    await bar.getByRole('button',{name:'快捷聊天'}).click();
    await visible('.agent-chat[open]');
    await page.keyboard.press('Escape');
    await loc('.agent-chat[open]').waitFor({state:'hidden'});
    await shot('11-notes');
    assert.equal(await page.evaluate(()=>JSON.stringify(history.state).includes('林致远')),false);
    assert.deepEqual(errors,[]);
    console.log(width,'PASS',engine,browser.version(),asset);
  } catch(err) {
    console.error(width,'FAIL',err,errors,await bar.innerText());
    if (evidence) await page.screenshot({path:resolve(evidence,width+'-failure.png')});
    process.exitCode=1;
  } finally { await ctx.close() }
}

(async()=>{
  for (const key of Object.keys(process.env)) {
    if (/^(ICLOUD_|GOOGLE_|PYICLOUD_|CRM_|KJGX_|AGENT_ACCESS_KEYS_JSON|DATABASE_URL)/.test(key)) throw Error('Use a clean test environment');
  }
  if(evidence)mkdirSync(evidence,{recursive:true});
  const {buildApp}=await import(resolve('packages/server/dist/app.js'));
  const {app,close}=await buildApp({storage:'memory',authMode:'dev',logger:false,remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0});
  const browser=engine==='webkit'?await webkit.launch():await chromium.launch({executablePath:process.env.CHROMIUM});
  try {
    const widths = process.argv.slice(2).map(Number);
    await Promise.all((widths.length ? widths : [320,390,1126]).map(w=>exercise(browser,app,w)));
  } finally { await browser.close();await close() }
})().catch(e=>{console.error(e);process.exitCode=1});
