// Run after pnpm build, with Playwright on NODE_PATH. See crm-navigation.cjs for the same
// isolated Fastify/Chromium setup. No real CRM login, phone calls, external requests or writes.
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { chromium, webkit } = require('playwright');
const engine = process.env.ENGINE || 'chromium';
const dist = resolve(process.env.WEB_DIST || 'packages/web/dist');
const evidence = process.env.EVIDENCE_DIR;
const build = readFileSync(resolve(dist, 'index.html'), 'utf8').match(/assets\/index-[\w-]+\.js/)[0];
const search = '.crm-desk-filter-tools input[type=search]';
const trigger = '.crm-desk-filter-tools [aria-haspopup=dialog]';
const region = '[aria-label="客户列表"][role=region]';
const row = '[data-customer-id]';
const placeholder = '.crm-desk-placeholder';

async function exercise(browser, app, width) {
  const mobile = width < 768;
  const ctx = await browser.newContext({
    viewport: { width, height: width === 320 ? 640 : width === 720 ? 450 : mobile ? 844 : 900 },
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai', hasTouch: mobile, serviceWorkers: 'block',
    reducedMotion: 'reduce', colorScheme: width === 430 ? 'dark' : 'light',
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5500);
  const errors = [];
  const report = { width, build, engine, version:browser.version(), date:new Date().toISOString() };
  const loc = sel => page.locator(sel);
  const input = loc(search);
  const button = name => page.getByRole('button', {name, exact:true});
  const dialog = loc('.crm-desk-filters dialog[open]');
  const chips = loc('[aria-label^="移除筛选条件"]');
  const key = k => page.keyboard.press(k);
  const focus = async target => assert.ok(await target.evaluate(el => el === document.activeElement), 'lost focus at ' + target);
  const tap = async target => mobile ? target.tap() : target.click();
  const results = n => page.waitForFunction(({region,row,n}) => document.querySelector(region)?.getAttribute('aria-busy') === 'false'
    && document.querySelectorAll(row).length === n && !document.querySelector('.crm-desk [role=alert]'), {region,row,n});
  const box = target => target.first().evaluate(el => {
    const {x,y,width,height} = el.getBoundingClientRect();
    return [x,y,width,height];
  });
  const shot = async name => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name+' page overflow');
    if (evidence) await page.screenshot({path:resolve(evidence, width+'-'+name+'.png')});
  };
  // Hold an exact response, including past subsequent queries. No timing guesses.
  let fail = false;
  const next = new Map();
  const gates = [];
  function pauseNext(path = '/api/v1/desk/customers') {
    const {promise, resolve:release} = Promise.withResolvers();
    const {promise:started, resolve:start} = Promise.withResolvers();
    assert.ok(!next.has(path), 'Already waiting for ' + path);
    next.set(path, {promise, start});
    gates.push(release);
    return {release, get started() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Missing request for ' + path)), 5500);
        started.then(() => { clearTimeout(timer); resolve() });
      });
    }};
  }
  page.on('pageerror', e => errors.push(e.message));
  await ctx.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin !== 'https://localhost' || req.method() !== 'GET') {
      errors.push(req.method() + ' ' + u.pathname);
      return route.abort();
    }
    if (!u.pathname.startsWith('/api/')) {
      const file = u.pathname === '/' || u.pathname === '/classic.html' ? '/index.html' : u.pathname;
      return route.fulfill({path:resolve(dist, '.' + file)});
    }
    const gate = next.get(u.pathname);
    if (gate) {
      next.delete(u.pathname);
      gate.start();
      await gate.promise;
    }
    if (u.pathname.endsWith('/desk/customers') && fail) {
      fail = false;
      return route.fulfill({status:503, json:{message:'演示服务暂时不可用'}});
    }
    const res = await app.inject({method:'GET', url:u.pathname + u.search});
    await route.fulfill({status:res.statusCode, contentType:res.headers['content-type'], body:res.rawPayload});
  });

  try {
    const reminders = pauseNext('/api/v1/followups');
    await page.goto('https://localhost/');
    await reminders.started;
    const today = button('今日安排与回电');
    await today.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const pinned = await box(today);
    reminders.release();
    await page.getByRole('button',{name:/逾期 2 项/}).waitFor();
    assert.deepEqual(await box(today), pinned, 'late reminders moved the current action');
    await tap(button('筛客户'));
    await results(6);
    report.initial = await box(loc(trigger));
    const field = await box(input), view = await box(loc('.crm-desk-filter-toolbar select'));
    if (mobile) assert.ok([report.initial, field, view].every(box => box[3] >= 40), 'small filter control');
    const loaded = await box(loc(row));
    await input.focus();
    const query = pauseNext();
    await page.keyboard.insertText('苏');
    await loc(placeholder).first().waitFor();
    await query.started;
    report.pending = await box(loc(trigger));
    assert.deepEqual(report.pending, report.initial);
    assert.deepEqual(await box(input), field);
    assert.deepEqual(await box(loc('.crm-desk-filter-toolbar select')), view);
    assert.equal(await loc(row).count(), 0);
    assert.ok(await button('选人入场').isDisabled() && await button('保存名单').isDisabled());
    assert.equal(await loc('.crm-desk-placeholder button').count(), 0);
    assert.equal(await input.getAttribute('aria-keyshortcuts'),null);
    await key('ArrowDown');
    await focus(input);
    report.skeleton = await box(loc(placeholder));
    assert.deepEqual(report.skeleton, loaded, 'placeholder should match loaded first row');
    await shot('waiting');
    query.release();
    await results(1);
    await focus(input);
    assert.deepEqual(await box(loc(row)), loaded);
    assert.deepEqual(await box(loc(trigger)), report.initial);
    const tab = engine === 'webkit' ? 'Alt+Tab' : 'Tab';
    await key(tab);
    await focus(button('清空搜索'));
    await key(tab);
    await focus(loc(trigger));
    await key('Enter');
    await dialog.waitFor();
    const gender = dialog.getByRole('radio', {name:'全部', exact:true});
    for (let i = 0; i < 4 && !await gender.evaluate(el=>el === document.activeElement); i++) await key(tab);
    await focus(gender);
    const update = pauseNext();
    await key('ArrowRight');
    await update.started;
    await focus(dialog.getByRole('radio', {name:'女'}));
    assert.equal((await dialog.locator('footer button').innerText()).trim(), '正在筛选…');
    await shot('filter');
    update.release();
    await dialog.getByText('查看结果（1 位）', {exact:true}).waitFor();
    await key('Escape');
    await dialog.waitFor({state:'hidden'});
    await page.waitForFunction(sel => document.activeElement?.matches(sel),trigger);
    if (!mobile) assert.ok(await loc('.crm-desk-filters dialog').evaluate(el => el.classList.contains('crm-filter-popover')),
      'desktop popover converted to a bottom sheet during exit');
    assert.deepEqual(await box(loc(trigger)), report.initial);
    await key(tab);
    // The native close event can run after the next Tab. It must not move focus back.
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    await focus(chips.first());
    await key('Enter');
    await results(1);
    await focus(loc(trigger));
    await shot('focus');
    await input.focus();
    await key('Escape');
    await results(6);
    await focus(input);
    await loc('select[aria-label="跟进视图"]').selectOption('overdue');
    await results(2);
    await input.fill('苏晚晴');
    await results(0);
    await key('ArrowDown');
    await focus(input);
    await shot('outside');
    await tap(button('在「全部」中查看 1 位'));
    await results(1);
    assert.equal(await input.inputValue(),'苏晚晴');
    assert.equal(await loc('[aria-label="跟进视图"]').inputValue(),'all');
    await focus(input);
    await shot('found');
    assert.equal(await input.getAttribute('aria-keyshortcuts'),'ArrowDown');
    await input.dispatchEvent('keydown', {key:'ArrowDown', isComposing:true, bubbles:true, cancelable:true});
    await focus(input);
    await key('Shift+ArrowDown');
    await focus(input);
    await key('ArrowDown');
    await focus(loc('.desk-customer-name:visible').first());
    assert.equal(await loc('.ac-split-detail:visible').count(),0);
    await shot('jump');
    const campaigns = pauseNext('/api/v1/campaigns');
    await tap(loc('.desk-customer-name:visible').first());
    await campaigns.started;
    const tasks = page.getByRole('tab',{name:'跟进',exact:true});
    await tap(tasks);
    await loc('[aria-label="跟进时间轴"]').waitFor();
    report.callback = await box(button('安排回电'));
    const [,top,,height] = report.callback;
    assert.ok(top >= 44 && top + height <= page.viewportSize().height, 'follow-up action is outside the viewport');
    await shot('followup');
    const selected = loc('[role="tab"][aria-selected="true"]');
    for (const [arrow,label] of [['ArrowLeft','沟通'],['Home','概览'],['ArrowLeft','关联活动'],['ArrowRight','概览'],['End','关联活动'],['ArrowLeft','保单明细'],['ArrowLeft','跟进']]) {
      await key(arrow);
      await focus(selected);
      assert.ok((await selected.innerText()).startsWith(label),arrow + ' should select ' + label);
      assert.equal(await selected.getAttribute('aria-controls'),await loc('[role=tabpanel]').getAttribute('id'));
      assert.equal(await selected.getAttribute('id'),await loc('[role=tabpanel]').getAttribute('aria-labelledby'));
      if (label === '关联活动') {
        assert.match(await selected.innerText(), /—/);
        assert.match(await loc('[role=tabpanel]').innerText(), /正在读取关联活动/);
        assert.doesNotMatch(await loc('[role=tabpanel]').innerText(), /暂无关联活动记录/);
      }
    }
    campaigns.release();
    await page.getByRole('tab',{name:/关联活动.*\d/}).waitFor();
    await key(tab);
    await focus(loc('[role=tabpanel]'));
    await key(tab);
    await focus(button('安排回电'));
    await tap(button('返回客户列表'));
    await page.waitForFunction(() => document.activeElement?.matches('.desk-customer-name'));
    await key('Enter');
    await page.waitForFunction(() => document.activeElement?.matches('.ac-split-detail'));
    await key('Escape');
    await page.waitForFunction(() => document.activeElement?.matches('.desk-customer-name'));
    await input.fill('临时关键词');
    await results(0);
    await tap(button('清空关键词'));
    await results(6);
    await focus(input);
    const stale = pauseNext();
    await input.fill('林');
    await stale.started;
    await input.fill('苏晚晴');
    await results(1);
    const staleResponse = page.waitForResponse(r=>new URL(r.url()).searchParams.get('query') === '林');
    stale.release();
    await (await staleResponse).finished();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    assert.match(await loc('.desk-customer-name:visible').first().innerText(),/苏晚晴/);
    await focus(input);
    fail = true;
    await input.fill('林致远');
    await page.getByRole('alert').filter({hasText:'客户名单加载失败'}).waitFor();
    assert.doesNotMatch(await loc('.crm-desk').innerText(),/没有匹配|没有符合|共 0 位/);
    assert.equal(await loc(row).count(),0);
    await shot('error');
    const retry = pauseNext();
    await button('重试').press('Enter');
    await retry.started;
    assert.equal(await loc('.crm-desk [role=alert]').count(),0);
    await focus(input);
    retry.release();
    await results(1);
    await focus(input);
    assert.equal(await input.inputValue(),'林致远');
    await tap(button('清空搜索'));
    await results(6);
    await focus(input);
    await tap(loc(trigger));
    await dialog.waitFor();
    await dialog.getByLabel('居住地址关键词').fill('示范街道'.repeat(18));
    await dialog.getByLabel('最小年龄').fill('25');
    await key('Escape');
    await results(0);
    await focus(loc(trigger));
    await shot('long');
    assert.equal(await chips.count(),2);
    await chips.first().press('Enter');
    await focus(chips.first());
    await chips.first().press('Enter');
    await focus(loc(trigger));
    await results(6);
    assert.deepEqual(errors,[]);
    console.log(width, 'PASS', engine, browser.version(), build, 'filter shift', report.pending[0]-report.initial[0], 'row', report.skeleton[3]);
  } catch (error) {
    report.error = String(error);
    if (evidence) await page.screenshot({path:resolve(evidence,width+'-failure.png')});
    console.error(width,'FAIL',error,errors);
    process.exitCode = 1;
  } finally {
    for (const release of gates) release();
    if (evidence) writeFileSync(resolve(evidence,width+'.json'), JSON.stringify(report,null,2));
    await ctx.close();
  }
}

(async () => {
  for (const name of Object.keys(process.env)) {
    if (/^(ICLOUD_|GOOGLE_|PYICLOUD_|CRM_|KJGX_|AGENT_ACCESS_KEYS_JSON|DATABASE_URL)/.test(name)) throw Error('Use a clean test environment');
  }
  if (evidence) mkdirSync(evidence, {recursive:true});
  assert.ok(['chromium','webkit'].includes(engine));
  const {buildApp} = await import(resolve('packages/server/dist/app.js'));
  const {app, close} = await buildApp({storage:'memory', authMode:'dev', logger:false, remindersAutoSyncIntervalSec:0, deliveryIntervalSeconds:0});
  const browser = engine === 'webkit' ? await webkit.launch() : await chromium.launch({executablePath:process.env.CHROMIUM});
  try {
    const widths = process.argv.slice(2).map(Number);
    await Promise.all((widths.length ? widths : [390,1440]).map(w => exercise(browser, app, w)));
  } finally { await browser.close(); await close() }
})().catch(err => { console.error(err); process.exitCode = 1 });
