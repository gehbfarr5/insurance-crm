// Run from the repository root after building web. Set NODE_PATH to Playwright.
// Optional WEB_DIST, CHROMIUM, EVIDENCE_DIR. No live server, profile or account.
const { chromium } = require('playwright');
const { resolve } = require('node:path');
const { mkdirSync } = require('node:fs');
const assert = require('node:assert/strict');

const web = resolve(process.env.WEB_DIST || 'packages/web/dist');
const evidence = process.env.EVIDENCE_DIR;
const day = new Date(Date.now()+8*3600e3).toISOString().slice(0,10);
const event = { id:'calendar-item', calendar_id:'calendar', uid:'one', etag:'first', title:'合成日程',
  start:day+'T09:30:00+08:00', end:day+'T10:00:00+08:00', editable:true, status:'confirmed',
  location:'', description:'合成备注', all_day:false };
const task = { id:'task', title:'合成待办', due_at:day, status:'open', icloud_reminder_id:'reminder',
  customer_id:'customer', customer_name:'测试顾客', customer_phone_last4:'1986', priority:'high', version:1,
  created_at:event.start, external_sync_allowed:true };
const reminder = { id:'reminder', list_id:'list', title:task.title, notes:'合成提醒', due_at:day, all_day:true,
  editable:true, customer_id:task.customer_id, completed:false, followup_id:task.id, followup_version:task.version };
const note = { note_id:'note', folder:'合成', title:'合成备忘', body:'测试内容', modified_at:event.start, etag:'second' };
const ready = items => ({ status:'ready', last_success_at:null, items });
const calendar = ready([event]);

async function verify(browser, width, height) {
  const mobile = width < 768;
  const page = await browser.newPage({viewport:{width,height}, locale:'zh-CN', timezoneId:'Asia/Shanghai',
    hasTouch:mobile, serviceWorkers:'block'});
  page.setDefaultTimeout(4800);
  const errors = [], previews = [];
  page.on('pageerror', error => errors.push(error.message));
  const get = selector => page.locator(selector);
  const button = name => page.getByRole('button',{name, exact:true});
  const press = key => page.keyboard.press(key);
  const focused = async locator => assert.ok(await locator.evaluate(el => el === document.activeElement), String(locator));
  const capture = async name => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth-innerWidth),0,name+' overflow');
    if (evidence) {
      await page.waitForTimeout(360); // Finish sidebar and picker transitions before capturing.
      await page.screenshot({path:resolve(evidence,width+'-'+name+'.png')});
    }
  };
  const nav = async title => {
    if (mobile) await get('.ac-mobile-sidebar-toggle').click();
    await get('.ac-sidebar-item[aria-label="'+title+'"]').click();
  };
  const backLayer = async selector => {
    const id = await page.evaluate(() => history.state.crmWorkspaceEntry);
    assert.ok(id);
    await page.goBack();
    await get(selector).waitFor({state:'hidden'});
    await page.waitForFunction(key => history.state.crmWorkspaceEntry === key, id);
  };
  const checkPreview = async (id, n) => {
    await get('.crm-intake[open] .crm-check').waitFor();
    assert.equal(await get('dialog[open]').count(),1);
    assert.equal(previews.length,n);
    assert.deepEqual(previews.at(-1).map(item => [item.target_id,item.operation]), [[id,'update']]);
    await button('收起').click();
    await get('dialog[open]').waitFor({state:'hidden'});
  };
  await page.route('**/*', async route => {
    const r = route.request(), u = new URL(r.url()), url = u.pathname;
    const block = () => {errors.push('blocked '+r.method()+' '+url);return route.abort()};
    if (u.origin !== 'https://localhost') return block();
    // Query and preview are intercepted here. No request leaves this context.
    if (r.method() === 'POST' && url === '/api/v1/today/query')
      return route.fulfill({json:{kind:'calendar',from:day,through:day,calendar}});
    if (r.method() === 'POST' && url === '/api/v1/intake/preview') {
      const items = r.postDataJSON().items;
      previews.push(items);
      return route.fulfill({json:{draft_id:'draft-'+previews.length,revision:1,items:items.map(item=>({...item,ready:false}))}});
    }
    if (r.method() !== 'GET') return block();
    if (!url.startsWith('/api/') && url !== '/health') return route.fulfill({path:resolve(web,'.'+(url==='/'?'/index.html':url))});
    const responses = {
      '/api/v1/workspace/stats':{stats:{total_customers:0}},
      '/api/v1/today':{calendar,reminders:ready([reminder])},
      '/api/v1/today/insights':{upcoming_anniversaries_30d:0, vip_uncontacted_30d:0, care_moments:[], funnel:[]},
      '/api/v1/recent-work':{today:day, days:[{date:day,count:0}], entries:[], selected_day:day},
      '/api/v1/customers':{customers:[]},
      '/api/v1/screenings':{items:[]},
      '/api/v1/followups':[task],
      '/api/v1/memos':[],
      '/api/v1/campaigns/summary':[],
      '/api/v1/apple-notes':{items:[note]},
      '/api/v1/apple-notes/note':{...note,status:'present'},
      '/api/v1/intake/providers':{providers:[]},
    };
    if (Object.hasOwn(responses,url)) return route.fulfill({json:responses[url]});
    return block();
  });
  await page.goto('https://localhost/');
  const composer = get('.today-composer textarea');
  await composer.focus();
  await press('Tab');
  assert.equal(await composer.inputValue(),'');
  await focused(button('填入示例'));
  await press('Enter');
  await focused(composer);
  assert.ok(await composer.inputValue());
  await composer.fill('');
  const plus = button('添加附件或快捷内容');
  await plus.click();
  await press('ArrowDown');
  await focused(get('.today-pop-item').first());
  await press('Escape');
  await focused(plus);
  await button('提及客户').click();
  await get('.today-pop-search').dispatchEvent('keydown',{key:'Enter',isComposing:true,bubbles:true});
  await focused(get('.today-pop-search'));
  await press('Control+k');
  await get('.v2-command[open]').waitFor();
  await press('Escape');
  await get('dialog[open],.today-popover').waitFor({state:'hidden'});
  await composer.fill('查询今日日程');
  await composer.press('Enter');
  await get('.today-query-result .today-result-row').click();
  await button('改期、补备注或取消').click();
  await checkPreview(event.id,1);
  await get('.today-query-result').waitFor();
  await press('Control+k');
  await get('.v2-command input').fill(task.title);
  await page.getByRole('option',{name:/合成待办/}).click();
  const picker = button('新到期日期');
  await picker.click();
  await press('Tab');
  await press('Escape');
  await focused(picker);
  assert.equal(await get('.ac-dp-popover').count(),0);
  await picker.click();
  await backLayer('.ac-dp-popover');
  await focused(picker);
  await picker.click();
  const selected = get('.ac-dp-grid [aria-pressed=true]');
  await selected.focus();
  await press('ArrowRight');
  await focused(selected);
  const next = await selected.getAttribute('aria-label');
  assert.notEqual(next,day);
  assert.ok(await get('.ac-dp-popover').evaluate(el => {
    const b = el.getBoundingClientRect();
    return b.left >= 0 && b.right <= innerWidth && el.scrollWidth <= el.clientWidth;
  }), 'Date picker overflows horizontally');
  await capture('picker');
  await get('.ac-dp-foot button').click();
  await focused(picker);
  assert.equal(await picker.innerText(),next);
  await button('预览原提醒改期').click();
  await checkPreview(reminder.id,2);
  assert.equal(previews[1][0].due_at,next);
  assert.equal(previews[1][0].status,undefined,'rescheduling must not reopen the task');
  await get('.today-query-result').waitFor();

  await nav('今日');
  await get('.ac-ev-pill').waitFor();
  await page.evaluate(() => document.fonts.ready);
  const oneLine = async () => assert.ok(await button('完整日历').evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el.firstChild);
    const r = range.getBoundingClientRect(), box = el.closest('header').getBoundingClientRect();
    return r.top>=box.top && r.bottom<=box.bottom && r.height<=20;
  }), '完整日历 wraps or escapes header');
  await oneLine();
  await capture('week');
  await get('.today-kpi-card').filter({hasText:'未来 30 天保单周年'}).click();
  await press('Tab');
  const care = get('[aria-label="筛选关怀类型"] [aria-checked=true]');
  await focused(care);
  assert.equal(await care.innerText(),'保单周年');
  await press('ArrowLeft');
  assert.equal(await care.innerText(),'生日');
  await button('下一周').click();
  await oneLine();
  await button('回到本周').click();
  await get('.ac-week-day-head[aria-current=date]').click();
  await get('.wc .today-agenda-row').waitFor();
  assert.equal(await get('.wc [role=radio][aria-checked=true]').innerText(),'日');
  await get('.today-agenda-row').click();
  await button('关闭详情').click();
  await get('.today-detail').waitFor({state:'hidden'});
  await page.waitForFunction(() => document.activeElement?.matches('.today-agenda-row'));
  await page.goBack();
  await button('完整日历').click();
  await get('.wc-week').waitFor();
  await button('查看日期').click();
  await backLayer('.ac-dp-popover');
  await focused(button('查看日期'));

  await nav('待办');
  await button('新建待办').click();
  await get('dialog.workflow-panel[open]').waitFor();
  await backLayer('dialog.workflow-panel');
  await focused(button('新建待办'));
  await nav('工作备忘');
  const filter = get('[aria-label="搜索备忘"]');
  await filter.fill('测试内容');
  await get('.memo-open').click();
  await button('编辑').click();
  await checkPreview(note.note_id,3);
  assert.equal(await filter.inputValue(),'测试内容');
  await button('清除筛选').click();
  assert.equal(await filter.inputValue(),'');
  await button('新建备忘').click();
  const body = get('dialog.workflow-panel textarea');
  await body.fill('本页暂存内容');
  await press('Escape');
  await button('继续草稿').click();
  assert.equal(await body.inputValue(),'本页暂存内容');
  await backLayer('dialog.workflow-panel');

  await nav('助手');
  await plus.click();
  await backLayer('.today-popover');
  await focused(plus);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({width,height,engine:browser.version(),previews:previews.map(items=>items[0].target_id),errors}));
  await page.close();
}

(async()=>{
  if (evidence) mkdirSync(evidence,{recursive:true});
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM});
  try {
    for (const [w,h] of [[390,844],[1126,701],[320,640],[720,450]]) await verify(browser,w,h);
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1});
