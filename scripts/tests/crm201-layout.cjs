// From repo root after pnpm build. Use a clean environment with NODE_PATH pointing to Playwright.
// Optional ENGINE=chromium|webkit, CHROMIUM, WEB_DIST, EVIDENCE_DIR. No web server, credentials, or external services.
const {chromium, webkit} = require('playwright');
const {resolve} = require('node:path');
const {readFileSync, existsSync, mkdirSync, writeFileSync} = require('node:fs');
const assert = require('node:assert/strict');
const engine = process.env.ENGINE || 'chromium';
assert.ok(['chromium','webkit'].includes(engine), 'ENGINE must be chromium or webkit');
const web = resolve(process.env.WEB_DIST || 'packages/web/dist');
const evidence = process.env.EVIDENCE_DIR;
const viewports = [[390,844], [1126,701], [1440,900], [320,640], [430,932], [767,840], [768,840], [1280,800], [720,450]];
const captureWidths = new Set([390, 1126, 1440]);

// Observe native focus, without installing handlers or changing system keyboard preferences.
const focused = page => page.evaluate(() => {
  const el = document.activeElement;
  return {tag:el.tagName, id:el.id, role:el.getAttribute('role'), label:el.getAttribute('aria-label')
    || el.getAttribute('placeholder') || el.innerText?.trim().slice(0, 32), tabIndex:el.tabIndex};
});
async function focusTrace(page, input, key) {
  await input.focus();
  const route = [await focused(page)];
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press(key);
    route.push(await focused(page));
  }
  return route;
}

async function run() {
  // Keep the memory backend completely separate from any configured account.
  for (const name of Object.keys(process.env)) {
    if (/^(ICLOUD_|GOOGLE_|PYICLOUD_|CRM_|KJGX_|AGENT_ACCESS_KEYS_JSON|DATABASE_URL)/.test(name)) {
      throw Error('Use a clean test environment without ' + name);
    }
  }
  const {buildApp} = await import(resolve('packages/server/dist/app.js'));
  const {app, store, close} = await buildApp({storage:'memory', authMode:'dev', remindersAutoSyncIntervalSec:0, deliveryIntervalSeconds:0});
  const browser = engine === 'webkit' ? await webkit.launch() : await chromium.launch({executablePath: process.env.CHROMIUM});
  const failures = [];
  const check = (ok, reason) => {if (!ok) failures.push(reason)};
  if (evidence) mkdirSync(evidence, {recursive:true});
  try {
    async function verifyLayout([width, height]) {
      // 720 x 450 at 2x exercises the reflow of a 1440 x 900 desktop at 200%.
      // This is a viewport simulation, not a native browser zoom test.
      const zoom = width === 720;
      const mobile = width < 768;
      const report = {width, height, engine, version:browser.version(), asset:readFileSync(resolve(web, 'index.html'), 'utf8').match(/assets\/index-[\w-]+\.js/)[0], overflow:{}};
      const ctx = await browser.newContext({viewport:{width,height}, hasTouch:mobile && !zoom, deviceScaleFactor:zoom ? 2 : 1, serviceWorkers:'block', locale:'zh-CN', timezoneId:'Asia/Shanghai'});
      const page = await ctx.newPage();
      page.setDefaultTimeout(4500);
      page.on('pageerror', e => failures.push(width + ' JS ' + e.message));
      const verify = (ok, reason) => check(ok, width + ' ' + reason);
      const first = selector => page.locator(selector).first();
      const box = async selector => {
        const value = await first(selector).boundingBox();
        assert.ok(value, 'Missing ' + selector);
        return value;
      };
      const nav = async title => {
        if (mobile) await first('.ac-mobile-sidebar-toggle').click();
        await first(title === '设置' ? '.ac-sidebar-footer button' : '.ac-sidebar-item[aria-label="'+title+'"]').click();
      };
      const sample = async key => {
        await page.waitForTimeout(360);
        await page.evaluate(() => document.fonts.ready);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        report.overflow[key] = overflow;
        verify(overflow === 0, key + ' overflow ' + overflow);
        if (evidence && (captureWidths.has(width) || key==='long' || (zoom && key==='list'))) await page.screenshot({path:resolve(evidence, width + '-' + key + '.png')});
      };
      try {
        await page.route('**/*', async route => {
          const req = route.request(), u = new URL(req.url());
          if (u.origin !== 'https://localhost') {
            failures.push(width + ' external request blocked');
            return route.abort();
          }
          // Fastify serves the SPA index for classic.html on a development build.
          if (u.pathname === '/classic.html' && !existsSync(resolve(web,'classic.html'))) {
            return route.fulfill({path:resolve(web,'index.html')});
          }
          if (!u.pathname.startsWith('/api/')) {
            return route.fulfill({path:resolve(web, '.' + (u.pathname === '/' ? '/index.html' : u.pathname))});
          }
          const res = await app.inject({method:req.method(), url:u.pathname+u.search, headers:req.headers(), payload:req.postDataBuffer() ?? undefined});
          const headers = {...res.headers};
          delete headers['content-length'];
          await route.fulfill({status:res.statusCode, headers:Object.fromEntries(Object.entries(headers).map(([k,v])=>[k,String(v)])), body:res.rawPayload});
        });
        await page.goto('https://localhost/');
        await first('.today-composer').waitFor();
        await sample('assistant');
        report.composer = await box('.today-composer');
        if (captureWidths.has(width)) {
          verify(report.composer.width === (mobile ? 358 : 672) && report.composer.height === 113, 'composer');
          for (const [key, name, selector] of [['search','搜索','dialog.v2-command'],['chat','快捷聊天','dialog.agent-chat']]) {
            const button = first('.crm-bar button[aria-label="'+name+'"]');
            await button.click();
            await first(selector + '[open]').waitFor();
            await sample(key);
            report[key] = await box(selector);
            report[key].duration = await first(selector).evaluate(el => getComputedStyle(el).transitionDuration);
            if (key === 'search') {
              verify(mobile || report.search.width === 700, 'search width');
              verify((await box('.v2-search-head')).height === 56, 'search height');
              const input = first('.v2-search-head input');
              await input.fill('苏晚晴');
              await page.getByRole('option',{name:/苏晚晴/}).first().waitFor();
              await input.dispatchEvent('keydown', {key:'Enter',isComposing:true,bubbles:true});
              verify(await first(selector).isVisible(), 'composition Enter closed search');
              await input.press('ArrowDown');
            } else if (width === 1126) {
              verify(report.chat.width === 500 && report.chat.height === 616 && report.chat.x === 411, 'chat geometry');
            }
            await page.keyboard.press('Escape');
            await first(selector).waitFor({state:'hidden'});
            verify(await button.evaluate(el => el === document.activeElement), key + ' focus restoration');
          }
        }
        if (!mobile) {
          report.side = await box('.ac-sidebar');
          verify(report.side.width === 204, 'sidebar');
          if (width === 1126) {
            const toggle = first('.ac-sidebar-collapse');
            report.side.duration = await first('.ac-sidebar').evaluate(el=>getComputedStyle(el).transitionDuration);
            await toggle.click();
            await page.waitForTimeout(340);
            verify((await box('.ac-sidebar')).width === 64, 'collapsed sidebar');
            report.reverse = await toggle.evaluate(async el => {
              const side = el.closest('aside'), frames = [];
              const start = performance.now();
              let count = 0;
              await new Promise(done => {
                const next = now => {
                  if (count < 5 && now-start >= count*65) { el.click(); count++; }
                  frames.push([Math.round(now-start), side.getBoundingClientRect().width]);
                  if (now-start < 660) requestAnimationFrame(next); else done();
                };
                requestAnimationFrame(next);
              });
              return frames;
            });
            verify((await box('.ac-sidebar')).width === 204 && report.reverse.every(([,w])=>w>=64 && w<=204), 'sidebar reversal');
          }
        }
        await nav('客户');
        await first('[data-customer-id]').waitFor();
        await page.getByRole('button',{name:'列表',exact:true}).click();
        await sample('list');
        report.frame = await box('.ac-app-main');
        report.summary = await box('.v2-view-counts');
        report.list = await box('.v2-list-row');
        report.filters = await box('.crm-desk-filters');
        const filterFirst = () => first('.crm-desk-filters').evaluate(filter =>
          Boolean(filter.compareDocumentPosition(document.querySelector('.v2-view-counts')) & Node.DOCUMENT_POSITION_FOLLOWING));
        verify(await filterFirst() === mobile, 'filter DOM order');
        verify((report.filters.y < report.summary.y) === mobile, 'filter visual order');
        if (width === 390) verify(Math.abs(report.summary.y - 133) <= 1, 'summary alignment');

        const summary = await page.locator('.v2-view-counts button').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().top));
        verify(summary.length === 4 && new Set(summary).size === (mobile ? 2 : 1),'summary rows');
        verify(Math.abs(report.list.height-56) <= 1, 'list row');
        const row = first('.v2-list-row');
        const toggle = row.locator('.v2-list-toggle');
        const targets = await row.locator('.desk-customer-name,button.tnum,[data-outcome="no_answer"],.v2-list-toggle').evaluateAll(nodes=>nodes.map(n=>{
          const {x:left,width,height} = n.getBoundingClientRect();
          return {left,right:left+width, width, height};
        }));
        report.targets = targets;
        verify(targets.length === 4 && targets.every((t,i) => t.width >= 40 && t.height >= (mobile?40:28)
          && t.right <= width && (!i || t.left >= targets[i-1].right)), 'independent targets');
        const number = await row.locator('button.tnum').boundingBox();
        await toggle.click();
        await sample('expanded');
        const expandedNumber = await row.locator('button.tnum').boundingBox();
        verify(number.x===expandedNumber.x && number.y===expandedNumber.y,'dial moved during expansion');
        verify(await row.locator('.v2-list-details').isVisible() && await row.locator('[data-outcome="invited"]').isVisible()
          && await row.locator('[data-outcome="rejected"]').isVisible(), 'expand detail and actions');
        await toggle.click();
        verify(!await row.locator('.v2-list-details').isVisible(), 'collapse');
        await page.getByRole('button',{name:'表格',exact:true}).click();
        await sample('table');
        report.column = await box('.v2-desk-table th');
        report.row = await box('.v2-desk-table tbody tr');
        verify(report.column.width === (mobile ? 180 : 266) && Math.abs(report.row.height - 40) <= 1, 'table geometry');
        if (captureWidths.has(width)) {
          await first('.crm-desk-filter-tools [aria-haspopup="dialog"]').click();
          await first('.crm-desk-filters dialog[open]').waitFor();
          await sample('filter');
          await page.keyboard.press('Escape');
          await first('.crm-desk-filters dialog').waitFor({state:'hidden'});
          await first('.v2-desk-table .desk-customer-name').click();
          await first('.ac-split-detail').waitFor();
          await sample('detail');
          report.profile = await box('.ac-split-aside');
          verify(mobile || report.profile.width === 391, 'profile');
          await page.keyboard.press('Escape');
          await first('.v2-desk-table').waitFor();
        }
        if (width === 390 || width === 1126) {
          await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
          await sample('dark');
          verify(await first('.ac-sidebar').evaluate(el=>getComputedStyle(el).transitionDuration==='0s'),'reduced motion');
          await page.emulateMedia({colorScheme:'light',reducedMotion:'no-preference'});
        }
        if (width === 390) {
          const input = first('.crm-desk-filter-tools input[type=search]');
          await input.fill('苏晚晴');
          await first('.v2-desk-table .desk-customer-name').waitFor();
          await input.focus();
          await page.setViewportSize({width:768, height});
          await page.waitForFunction(()=>document.querySelector('.v2-col-grip').getAttribute('aria-valuenow')==='266');
          verify(!await filterFirst() && await input.evaluate(el=>el===document.activeElement && el.value==='苏晚晴'), 'desktop resize lost search focus');
          await page.setViewportSize({width,height});
          await page.waitForFunction(()=>document.querySelector('.v2-col-grip').getAttribute('aria-valuenow')==='180');
          verify(await filterFirst() && await input.evaluate(el=>el===document.activeElement && el.value==='苏晚晴'), 'mobile resize lost search focus');
          await input.fill('');
          await first('.v2-desk-table .desk-customer-name').waitFor();
          await input.focus();
          const tab = [await focused(page)];
          await page.keyboard.press('Tab');
          tab.push(await focused(page));
          verify(await first('.crm-desk-filter-tools [aria-haspopup=dialog]').evaluate(el=>el===document.activeElement),'Tab to filters');
          await page.keyboard.press('Tab');
          tab.push(await focused(page));
          verify(await first('.v2-view-counts button').evaluate(el=>el===document.activeElement),'Tab to summary');
          if (engine === 'webkit') {
            const candidate = {Tab:tab, 'Alt+Tab':await focusTrace(page, input, 'Alt+Tab')};
            const control = await ctx.newPage();
            const fixture = '<input id="first"><button id="filter">筛选</button><button id="summary">符合条件</button><input id="last">';
            await control.setContent(fixture);
            const native = {};
            for (const key of ['Tab', 'Alt+Tab']) native[key] = await focusTrace(control, control.locator('#first'), key);
            await control.close();
            await page.bringToFront();
            report.focus = {fixture, native, candidate};
            console.log('390 focus', JSON.stringify(report.focus));
          }
          await first('.v2-col-grip').press('ArrowRight');
          await page.getByRole('button',{name:'列表',exact:true}).click();
          await page.getByRole('button',{name:'表格',exact:true}).click();
          verify((await box('.v2-desk-table th')).width===192,'column resize persisted');
        }
        if (width === 320) {
          // Exercise the longest dialable digit count through a real memory-store row.
          const fixture = await store.createCustomer({
            name:'合成测试超长姓名用于检查列表换行和截断', primary_phone:'100000000000000000', source_type:'manual',
          }, {actorId:'human_web',actorType:'human',crmOnly:true});
          assert.ok(fixture.created);
          await page.getByRole('button',{name:'列表',exact:true}).click();
          await first('.crm-desk-filter-tools input[type=search]').fill(fixture.customer.name);
          const longRow = first('[data-customer-id="'+fixture.customer.id+'"]');
          await longRow.waitFor();
          await sample('long');
          const stress = await longRow.evaluate(el=>{
            const name = el.querySelector('.desk-customer-name').getBoundingClientRect();
            const phone = el.querySelector('button.tnum').getBoundingClientRect();
            const noAnswer = el.querySelector('[data-outcome="no_answer"]').getBoundingClientRect();
            return [name.width, name.right, phone.left, phone.right, noAnswer.left, document.documentElement.scrollWidth];
          });
          report.longLabel = stress;
          verify(stress[0]>=40 && stress[1]<=stress[2] && stress[3]<=stress[4] && stress[5]===width, 'long phone collision');
        }
        for (const [title,key] of [['平台会','campaigns'],['今日','today'],['工作日历','calendar'],['工作备忘','notes'],['待办','tasks'],['待核对','inbox'],['设置','settings']]) {
          await nav(title);
          if (key === 'tasks') await first('.task-views [aria-label="卡片"]').click();
          await sample(key);
          if (key === 'tasks') {
            report.cards = await first('.task-cards').evaluate(el=>getComputedStyle(el).gap);
            verify(report.cards==='16px','card gap');
          }
          if (key === 'inbox') {
            report.inbox = await first('.inbox-record > summary, .inbox-row').evaluate(el=>getComputedStyle(el).padding);
            verify(report.inbox==='10px 20px','inbox padding');
          }
          if (key === 'settings') {
            report.settings = await first('.crm-settings-groups').evaluate(el=>getComputedStyle(el).gap);
            verify(report.settings==='40px','settings gap');
          }
        }
      } catch (err) {
        failures.push(width + ' ' + err.stack);
      } finally {
        await ctx.close();
        report.errors = failures.filter(x=>x.startsWith(width + ' '));
        console.log(width, report.errors.length ? report.errors : 'PASS');
        if (evidence) writeFileSync(resolve(evidence,width+'.json'),JSON.stringify(report,null,2));
      }
    }
    const selected = viewports.filter(([width])=>process.argv.length===2 || process.argv.slice(2).includes(String(width)));
    assert.ok(selected.length, 'Select a supported viewport width');
    for (let i=0; i<selected.length; i+=3) await Promise.all(selected.slice(i, i+3).map(verifyLayout));
  } finally {
    await browser.close();
    await close();
  }
  assert.deepEqual(failures,[]);
}
run().catch(error=>{console.error(error); process.exitCode=1});
