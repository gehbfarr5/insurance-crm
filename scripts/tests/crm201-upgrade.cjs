// Serve two *local* Vite builds in succession so a real service worker upgrades.
// Requires a merged classic.html in WEB_DIST and an isolated 2.0.0 OLD_WEB_DIST.
for (const key of Object.keys(process.env)) {
  if (/^(ICLOUD_|GOOGLE_|PYICLOUD_|CRM_|KJGX_|AGENT_ACCESS_KEYS_JSON|DATABASE_URL)/.test(key))
    throw Error('Use a clean test environment without ' + key);
}
const assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {readFileSync}=require('node:fs');
const {resolve}=require('node:path');
const {chromium}=require('playwright');

async function main(){
  const {buildApp}=await import(resolve('packages/server/dist/app.js'));
  const previous=resolve(process.env.OLD_WEB_DIST),current=resolve(process.env.WEB_DIST);
  const hash=dir=>readFileSync(resolve(dir,'sw.js'),'utf8').match(/namespace \+ "([a-f0-9]{16})"/)[1];
  const before=hash(previous), after=hash(current);
  assert.notEqual(before,after);
  const app=await buildApp({storage:'memory',authMode:'dev',remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0});
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM});
  let dir;
  const server=createServer(async(req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if(req.method!=='GET'){res.writeHead(405);res.end();return}
    if(path.startsWith('/api/')){
      const got=await app.app.inject({method:'GET',url:req.url});
      res.writeHead(got.statusCode,{'Content-Type':'application/json'});res.end(got.rawPayload);return;
    }
    const name=path==='/'?'index.html':path.slice(1);
    if(!/^(?:index\.html|classic\.html|manifest\.webmanifest|sw\.js|assets\/[\w.-]+)$/.test(name)){
      res.writeHead(404);res.end();return;
    }
    const types={js:'text/javascript',css:'text/css',html:'text/html',png:'image/png',webmanifest:'application/manifest+json'};
    try{
      const file=readFileSync(resolve(dir,name));
      res.writeHead(200,{'Content-Type':types[name.split('.').pop()]||'application/octet-stream','Cache-Control':'no-store','Vary':'Origin'});
      res.end(file);
    }catch(e){if(e.code!=='ENOENT')throw e;res.writeHead(404);res.end()}
  });
  try{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const root='http://127.0.0.1:'+server.address().port+'/';
    for(const [width,height] of [[1126,701],[390,844],[1440,900]]){
      const ctx=await browser.newContext({viewport:{width,height},locale:'zh-CN',timezoneId:'Asia/Shanghai'});
      const page=await ctx.newPage();
      const errors=[];
      page.on('pageerror',err=>errors.push(err.message));
      page.setDefaultTimeout(10000);
      const ready=()=>page.locator('.v2-assistant textarea').first().waitFor();
      const activated=version=>page.waitForFunction(async v=>navigator.serviceWorker.controller &&
        (await caches.keys()).length===1 && (await caches.keys())[0].endsWith(v),version);
      dir=previous;
      await page.goto(root);await ready();await activated(before);
      dir=current;
      await page.evaluate(async()=>{const registration=await navigator.serviceWorker.ready;await registration.update()});
      await activated(after);await page.reload();await ready();
      const cache=await page.evaluate(async()=>(await (await caches.open((await caches.keys())[0])).keys()).map(r=>new URL(r.url).pathname));
      assert.ok(cache.length>0 && cache.every(url=>url.startsWith('/assets/')));
      await ctx.setOffline(true);
      for(let i=0;i<2;i++){
        await page.reload({waitUntil:'domcontentloaded'});
        await page.getByRole('button',{name:'重新连接'}).waitFor();
      }
      await ctx.setOffline(false);await ready();
      await page.goto(root+'classic.html');
      await page.locator('a[href="./"]:visible').first().click();
      await ready();assert.deepEqual(errors,[]);
      console.log(JSON.stringify({time:new Date(),browser:browser.version(),width,height,before,after,assets:cache.length,
        offlineReloads:2,onlineRecovery:true,classicReturn:true}));
      await ctx.close();
    }
  }finally{server.close();await browser.close();await app.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
