// Opt-in real CLI test. No arbitrary input, saved CRM token or CRM account.
// Only --web opens an ephemeral loopback server, with a random one-use advisor credential.
// node --import tsx scripts/tests/agent-model-smoke.mjs codex memo --web
// node --import tsx scripts/tests/agent-model-smoke.mjs antigravity follow --web
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
const provider=process.argv[2], scenario=process.argv[3];
assert(['codex','antigravity'].includes(provider),'Specify codex or antigravity');
const cases={
 memo:['assistant/route','记一条 CRM 工作备忘，正文原样保留：“周五前准备两份对比表。”'],
 follow:['assistant/route','林致远已接通电话，周四答应来，周六待定，明天下午三点再回电。'],
 screen:['assistant/route','筛选住宅地址包含合成验证路、年龄45至60岁的客户。'],
 due:['assistant/route','下周需要联系哪些人？'],
 refine:['assistant/route','再排除暂停电话的客户，其他条件保持不变。'],
 lookup:['assistant/route','查客户尾号 1001'],
 calendar:['assistant/route','查一下明天的日程安排'],
 interpret:['assistant/interpret','电话未接通，没有约定下一步。'],
 probe:['intake/providers/'+provider+'/probe','合成连接测试。只记到 CRM 工作备忘，正文原样保留：“周五整理办公用品。”'],
};
assert(Object.hasOwn(cases,scenario),'Specify a fixed synthetic test case');
const [path,text]=cases[scenario];
const due_context={from:'2026-12-21',through:'2026-12-27',address_query:'合成验证路',action_type:'call'};
const payload=scenario==='probe'?{}:scenario==='refine'?{provider,text,due_context}:{provider,text};
const web=process.argv[4]==='--web';
assert(process.argv.length===(web?5:4),'Unexpected options');
if(web)assert(provider==='codex'&&scenario==='memo'||provider==='antigravity'&&scenario==='follow','Unsupported web sample');
const webOptions={evidence:process.env.EVIDENCE_DIR,executablePath:process.env.CHROMIUM};
const cliEnv=Object.fromEntries(['HOME','PATH','TMPDIR','LANG','CRM_AGY_MODEL','CRM_CODEX_MODEL','CODEX_HOME']
  .filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
for(const key of Object.keys(process.env)) if(!['HOME','PATH','TMPDIR','LANG'].includes(key)) delete process.env[key];
const token=randomUUID();
process.env.CRM_INTAKE_WORKER_TOKEN=token;
process.env.CRM_AGENT_DEFAULT_PROVIDER=provider;
const {buildApp}=await import('../../packages/server/src/app.ts');
const advisor=randomUUID();
const h=await buildApp({storage:'memory',authMode:'bearer',agentKeys:{human_smoke:advisor},logger:false,
  googleSync:{enabled:false},deliveryIntervalSeconds:0,remindersAutoSyncIntervalSec:0});
const post=async (suffix,payload)=>{
  const r=await h.app.inject({method:'POST',url:'/intake-worker/v1/'+suffix,payload,headers:{authorization:'Bearer '+token}});
  assert.equal(r.statusCode,200);return r.json();
};
const py=`
import json,sys,os,shutil,runpy,subprocess,re,contextlib
job=json.load(sys.stdin)
worker=runpy.run_path('scripts/intake-model-worker.py')
cfg={'codex':shutil.which('codex'),'agy':shutil.which('agy'),'codex_home':os.environ.get('CODEX_HOME',os.path.expanduser('~/.codex'))}
try:
    with contextlib.redirect_stdout(sys.stderr):
        result=worker['draft'](cfg,job)
    print(result)
except subprocess.CalledProcessError as err:
    # Only report known diagnostics, never emit user content, logins or CLI output.
    print('CLI exit',err.returncode, file=sys.stderr)
    for pattern in ['unknown feature[: ]+[a-z_]+','invalid configuration','unrecognized option','unexpected argument','unsupported','unauthorized','invalid schema','quota','timed out','connection reset','login required','not logged in','rate limit','invalid type','403 Forbidden']:
        found=re.search(pattern,(err.stderr or '')+(err.stdout or ''),re.I)
        if found: print(found.group(0),file=sys.stderr)
    sys.exit(1)
`;
const providers=[provider];
const start=Date.now();
let browser;
try {
  await post('heartbeat',{providers});
  if(web){
    const {modelBrowser}=await import('./agent-model-web.mjs');
    browser=await modelBrowser({app:h.app,advisor,provider,scenario,text,...webOptions});
  }
  const req=browser?browser.response():h.app.inject({url:'/api/v1/'+path,method:'POST',payload,
    headers:{authorization:'Bearer '+advisor}}).then(r=>r);
  let job;
  for(let i=0;i<(web?240:50)&&!job;i++){await delay(25);job=(await post('claim',{providers})).job;}
  assert(job,'no model job');assert.equal(job.text,text);assert.equal(job.provider,provider);
  const beat=setInterval(()=>void post('heartbeat',{providers}),10000);
  let raw='';
  try{
    await new Promise((resolve,reject)=>{
      const child=spawn('python3',['-c',py],{env:cliEnv,stdio:['pipe','pipe','inherit']});
      child.stdout.setEncoding('utf8');child.stdout.on('data',s=>{raw+=s});
      child.once('error',reject);child.once('close',code=>code===0?resolve():reject(new Error('CLI draft failed')));
      child.stdin.end(JSON.stringify(job));
    });
  }finally{
    clearInterval(beat);
    if(raw)assert(Array.isArray(JSON.parse(raw).items));
    assert.equal((await post('result',{id:job.id,...raw?{raw:raw.trim()}:{}})).ok,true);
  }
  const result=await req;
  assert.equal(result.statusCode,200,result.body.slice(0,150));
  const item=result.json();
  if(scenario==='memo'){
    assert.equal(item.kind,'intake');assert.equal(item.preview.model_status,'configured');
    assert.equal(item.preview.items.length,1);assert.equal(item.preview.items[0].destination,'crm_work_memo');
    assert.equal(item.preview.items[0].body,'周五前准备两份对比表。');assert(item.preview.items[0].ready);
  }else if(scenario==='follow'){
    assert.equal(item.kind,'follow');assert.equal(item.query,'林致远');assert.equal(item.suggestion.outcome,'connected');
    assert.deepEqual(item.suggestion.replies.map(r=>r.reply),['accepted','tentative']);
    const tomorrow=new Date(Date.now()+32*3600000).toISOString().slice(0,10);
    assert.equal(Date.parse(item.suggestion.next.due_at),Date.parse(tomorrow+'T15:00:00+08:00'));
  }else if(scenario==='screen'){
    assert.equal(item.kind,'screening');assert.equal(item.filters.min_age,45);assert.equal(item.filters.max_age,60);
    assert.equal(item.filters.address_query,'合成验证路');assert.equal(item.total,0);
  }else if(scenario==='refine'){
    assert.deepEqual(item,{kind:'due',...due_context,exclude_paused:true});
  }else if(scenario==='lookup'){assert.equal(item.kind,'customer');assert.equal(item.query,'1001');}
  else if(scenario==='interpret'){assert.equal(item.outcome,'no_answer');assert.equal(item.next,undefined);assert.equal(item.replies.length,0);}
  else if(scenario==='probe'){assert.equal(item.provider.verified,true,item.provider.reason);}
  else {assert.equal(item.kind,scenario);}
  await browser?.verify(item);
  assert.equal((await post('claim',{providers})).job,null);
  console.log(new Date().toISOString(),'PASS',provider,scenario,Date.now()-start,'ms',web&&scenario==='memo'?'one draft, confirmed once and verified':'one draft, no confirmation');
} finally {
  try{await browser?.close();}finally{await h.close();}
}
