// macOS only. No real client profile, cloud/model turn, database, or caller-provided URL.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {homedir} from 'node:os';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {fragment} from '../agent-connect.mjs';

const tools = ['find_customers', 'customer_brief', 'open_followups', 'propose_followup', 'proposal_status'];
const binaries = {codex:'codex','claude-code':'claude',gemini:'gemini',antigravity:'agy',openclaw:'openclaw'};
const urlPath = '/crm/crm-agent-mcp';
function fixture(message) {
  switch (message.method) {
    case 'initialize':
      return {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'baogu-fixture',version:'1'}};
    case 'ping': return {};
    case 'tools/list':
      return {tools:tools.map(name=>({name, description:'Synthetic '+name, inputSchema:{type:'object',properties:{}}}))};
    case 'tools/call':
      assert.equal(message.params.name,'find_customers');
      return {content:[{type:'text', text:JSON.stringify({total:0,items:[]})}]};
  }
}

function prepare(client, home, base, token) {
  const cwd = join(home, 'work');
  for (const path of [cwd, '.codex', '.gemini/config', '.claude', '.openclaw', 'tmp']) {
    mkdirSync(path.startsWith('/') ? path : join(home,path), {recursive:true, mode:0o700});
  }
  const save = (file,value) => writeFileSync(join(home,file),
    typeof value==='string'?value:JSON.stringify(value), {flag:'wx', mode:0o600});
  const config = fragment(client,base);
  const env = {
    HOME:home, TMPDIR:join(home,'tmp'), CODEX_HOME:join(home,'.codex'), CLAUDE_CONFIG_DIR:join(home,'.claude'),
    XDG_CONFIG_HOME:join(home,'.config'), XDG_DATA_HOME:join(home,'.local'), XDG_CACHE_HOME:join(home,'.cache'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1', DISABLE_AUTOUPDATER:'1', BROWSER:'/usr/bin/true',
    TERM:'xterm', NO_COLOR:'1', LANG:'en_US.UTF-8', PATH:process.env.PATH,
  };
  if(client==='openclaw'){
    env.BAOGU_OPENCLAW_TOKEN=token;
    save('.openclaw/openclaw.json',config);
  } else if (client==='codex') {
    save('.codex/config.toml', config);
    env.BAOGU_CODEX_TOKEN=token;
  } else if (client==='gemini') {
    save('.gemini/settings.json',config);
    save('.gemini/trustedFolders.json',{[cwd]:'TRUST_FOLDER'});
    env.BAOGU_GEMINI_TOKEN=token;
  } else if (client==='claude-code') {
    env.BAOGU_CLAUDE_CODE_TOKEN=token;
  } else {
    // The OAuth registration requires an account. Test the transport using ONLY
    // our random, temporary fixture credential. agy does not expand header variables.
    config.mcpServers.baogu.headers={Authorization:'Bearer '+token};
    save('.gemini/config/mcp_config.json',config);
  }
  const realHome = realpathSync(homedir());
  const blocked = ['.codex','.claude','.claude.json','.gemini','.openclaw','.config','Library','Documents']
    .map(name=>'(subpath '+JSON.stringify(join(realHome,name))+')').join(' ');
  // Codex's HTTP transport fails under a single-port macOS sandbox rule.
  // Permit loopback only, with a fresh profile pointing solely at this test server.
  const policy='(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:'+
    (client==='codex'?'*':new URL(base).port)+'")) (deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc")) '+
    '(deny file-read* file-write* '+blocked+')';
  const binary=execFileSync('/usr/bin/which',[binaries[client]],{encoding:'utf8',env,cwd}).trim();
  const command=(...args)=>['-p',policy,binary,...args];
  const opts={cwd,env,encoding:'utf8'};
  const run=(args,input)=>execFileSync('/usr/bin/sandbox-exec',command(...args),
    {...opts,input,timeout:15000,stdio:'pipe'}).trim();
  const version=run(['--version']);
  if(client==='claude-code')run(['mcp','add-json','--scope','local','baogu','-'],JSON.stringify(config.mcpServers.baogu));
  return {version,cwd,run,start:args=>spawn('/usr/bin/sandbox-exec',command(...args),{...opts,stdio:'pipe'})};
}

function rpcChild(proc, acp) {
  const pending=new Map();
  let counter=0;
  const send=message=>proc.stdin.write(JSON.stringify({...acp?{jsonrpc:'2.0'}:{},...message})+'\n');
  const closed=once(proc,'close');
  const lines=createInterface({input:proc.stdout});
  lines.on('line',line=>{
    if(!line.startsWith('{'))return;
    const message=JSON.parse(line);
    if(message.method)return;
    pending.get(message.id)?.(message);
  });
  proc.stderr.resume();
  const rpc=(method,params)=>new Promise((resolve,reject)=>{
    const id=++counter;
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('Timed out: '+method));},15000);
    pending.set(id,m=>{
      clearTimeout(timer);
      pending.delete(id);
      if(m.error)reject(Error(method+': '+m.error.message));
      else resolve(m.result);
    });
    send({id,method,params});
  });
  const stop=async()=>{
    proc.stdin.end();
    const kill=setTimeout(()=>proc.kill('SIGKILL'),3000);
    try { await closed; } finally { clearTimeout(kill); }
  };
  return {rpc,stop,notify:method=>send({method,params:{}})};
}

async function checkClient(client, env, onTools, app) {
  if(client==='claude-code' || client==='gemini' || client==='openclaw'){
    const child=env.start(client==='openclaw'?['mcp','probe','baogu','--json']:['mcp','list']);
    let output='',diagnostics='';
    const end=once(child,'close');
    child.stdout.on('data',data=>{output+=data;});
    child.stderr.on('data',data=>{diagnostics+=data;});
    const limit=setTimeout(()=>child.kill('SIGKILL'),18000);
    try {
      const [code]=await end;
      assert.equal(code,0);
      if(client==='openclaw'){
        const report=JSON.parse(output);
        const expected=tools.filter(name=>!app || name!=='propose_followup').map(name=>'baogu__'+name);
        assert.deepEqual(report.tools.sort(),expected.sort());
        assert.deepEqual(report.diagnostics,[]);
        return 'OpenClaw probe, '+report.tools.length+' tools'+
          (/health-state write failed/.test(diagnostics)?'; local health-state persistence BLOCKED':'');
      }
      assert.match(output+diagnostics,/baogu[^\n]*\bConnected\b/);
    } finally {clearTimeout(limit);}
    return 'MCP health check';
  }
  const agy=client==='antigravity';
  if(agy)assert.match(env.run(['mcp','list']),/baogu.*http.*enabled/);
  const {rpc,stop,notify}=rpcChild(env.start(agy?['acp','--disable-telemetry']:['app-server']),agy);
  const clientInfo={name:'baogu_fixture',version:'1.0.0'};
  try{
    if(agy){
      await rpc('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo});
      try {await rpc('session/new',{cwd:env.cwd,mcpServers:[]});}
      catch(err){
        if(!err.message.includes('Authentication required'))throw err;
        return 'MCP only; ACP model session BLOCKED (Authentication required)';
      }
      return 'MCP only; no model turn';
    }
    await rpc('initialize',{clientInfo,capabilities:{experimentalApi:true}});
    notify('initialized');
    const {data}=await rpc('mcpServerStatus/list',{});
    const inventory=Object.keys(data.find(item=>item.name==='baogu')?.tools??{});
    const {thread}=await rpc('thread/start',{cwd:env.cwd,ephemeral:true});
    const call=async(tool,args)=>{
      const reply=await rpc('mcpServer/tool/call',{threadId:thread.id,server:'baogu',tool,arguments:args});
      if(reply.isError)throw Error('MCP call rejected: '+tool);
      return reply.structuredContent ?? JSON.parse(reply.content.find(item=>item.type==='text').text);
    };
    if(onTools)await onTools(call,inventory);
    else {
      assert.deepEqual(inventory.sort(),[...tools].sort());
      assert.deepEqual(await call('find_customers',{query:'合成测试'}),{total:0,items:[]});
    }
    return 'Codex app-server tool call; no model turn';
  }finally{await stop();}
}

// The endpoint is always loopback. For integration checks the only upstream is
// an in-process Fastify app supplied by the synthetic CRM test.
export async function runClient(client,{app,token='synthetic-'+randomUUID(),onTools}={}){
  assert.equal(process.platform,'darwin','The CLI process isolation recipe needs macOS');
  assert.ok(Object.hasOwn(binaries,client));
  assert.match(token,/^synthetic-[0-9a-f-]{36}$/);
  const home=mkdtempSync(join(realpathSync('/tmp'),'baogu-mcp-client-'));
  const methods=[], successes=[], failures=[];
  let advertised;
  const server=createServer(async (req,res)=>{
    try{
      const path=new URL(req.url,'http://127.0.0.1').pathname;
      if(path!==urlPath){res.writeHead(404);return res.end();}
      if(req.headers.authorization!=='Bearer '+token){
        failures.push('Unexpected Authorization header');res.writeHead(401);return res.end();
      }
      let body='';
      for await (const chunk of req)body+=chunk;
      const message=body?JSON.parse(body):null;
      if(message?.method)methods.push(message.method);
      if(app){
        const result=await app.inject({method:req.method,url:'/crm-agent-mcp',headers:req.headers,payload:body||undefined});
        if(message?.method && (result.statusCode===202 ||
          (result.statusCode===200 && result.json().result)))successes.push(message.method);
        if(message?.method==='tools/list' && result.statusCode===200){
          advertised=result.json().result.tools.map(t=>t.name).sort();
          const expected=tools.filter(name=>client==='codex'||name!=='propose_followup').sort();
          assert.deepEqual(advertised,expected);
        }
        res.writeHead(result.statusCode,result.headers);
        return res.end(result.rawPayload);
      }
      if(req.method!=='POST'){res.writeHead(405,{allow:'POST'});return res.end();}
      if(message.id===undefined){res.writeHead(202);return res.end();}
      const result=fixture(message);
      const payload=result?{result}:{error:{code:-32601,message:'Method not found'}};
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({jsonrpc:'2.0',id:message.id,...payload}));
    }catch(error){failures.push(error.message);res.writeHead(500);res.end();}
  });
  try{
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port+'/crm';
    const env=prepare(client,home,base,token);
    const result=await checkClient(client,env,onTools,app);
    assert.deepEqual(failures,[]);
    const observed=app?successes:methods;
    const required=[client==='gemini'?'ping':'tools/list'];
    if(!app || !observed.includes('server/discover'))required.push('initialize','notifications/initialized');
    if(client==='codex')required.push('tools/call');
    for(const method of required)assert.ok(observed.includes(method),'Missing successful '+method+' in '+observed);
    console.log(JSON.stringify({date:new Date().toISOString(),target:app?'memory CRM':'mock',client,version:env.version,
      result,methods:[...new Set(observed)],advertised,authenticated:true,transport:'PASS'}));
  }finally{
    server.close();
    server.closeAllConnections();
    rmSync(home,{recursive:true,force:true});
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const names=process.argv.slice(2);
  for (const id of names.length?names:Object.keys(binaries).filter(id=>id!=='openclaw'))await runClient(id);
}
