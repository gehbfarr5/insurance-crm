// HTTPS transport integration, including the /crm proxy prefix. No accounts or remote services.
// Requires OpenSSL 3 and Node 22.19+ (setDefaultCACertificates). Run as a standalone process.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setDefaultCACertificates } from 'node:tls';
import { endpoint } from '../agent-connect.mjs';

for(const key of Object.keys(process.env)) {
  if(!['PATH','HOME','TMPDIR','LANG'].includes(key))delete process.env[key];
}
const {buildApp}=await import('../../packages/server/src/app.ts');
const temp=mkdtempSync(join(tmpdir(),'baogu-fixture-'));
function localTLS() {
  try {
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
      '-keyout','local.key','-out','local.crt','-days','1','-subj','/CN=localhost',
      '-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{cwd:temp,stdio:'pipe'});
    const cert=readFileSync(join(temp,'local.crt'));
    setDefaultCACertificates([cert.toString()]);
    return {cert,key:readFileSync(join(temp,'local.key'))};
  } finally {rmSync(temp,{recursive:true,force:true});}
}

const clients=['chatgpt','claude','bailian','dify','muse'];
const human=randomUUID(),secret=randomUUID(),workflowKey=randomUUID();
const keys=Object.fromEntries(clients.map(id=>[id,randomUUID()]));
let handle;
let introspections=0;
let drafts=0;
const server=createServer(localTLS(),async(req,res)=>{
  const body=[];
  for await(const chunk of req)body.push(chunk);
  const value=Buffer.concat(body).toString();
  const json=result=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));};
  if(req.url==='/introspect'){
    assert.equal(req.headers.authorization,'Basic '+Buffer.from('fixture:'+secret).toString('base64'));
    const id=clients.find(id=>keys[id]===new URLSearchParams(value).get('token'));
    introspections++;
    return json(id?{active:true,iss:origin,aud:resource,sub:'fixture',client_id:id,scope:'crm.read crm.propose',
      exp:Math.floor(Date.now()/1000)+120}:{active:false});
  }
  if(req.url==='/v1/workflows/run'){
    assert.equal(req.headers.authorization,'Bearer '+workflowKey);
    const {user,...input}=JSON.parse(value);
    assert.match(user,/^draft-/);
    assert.deepEqual(input,{inputs:{text:'合成活动通知'},response_mode:'blocking'});
    drafts++;
    return json({data:{status:'succeeded',outputs:{draft:'合成活动通知草稿'}}});
  }
  assert.ok(req.url.startsWith('/crm/'));
  const route=await handle.app.inject({method:req.method,url:req.url.slice(4),headers:req.headers,payload:value||undefined});
  res.writeHead(route.statusCode,route.headers);res.end(route.rawPayload);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const origin='https://127.0.0.1:'+server.address().port;
const base=origin+'/crm',resource=base+'/crm-agent-mcp';
const post=(url,token,body)=>fetch(url,{method:'POST',redirect:'error',
  headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...(token?{authorization:'Bearer '+token}:{})},
  body:JSON.stringify(body)});
const request=async(url,token,body)=>{
  const res=await post(url,token,body);
  assert.equal(res.status,200);
  return res.json();
};
const api=(path,body)=>request(base+'/api/v1/assistant/'+path,human,body);
try {
  handle=await buildApp({authMode:'bearer',storage:'memory',agentKeys:{human_web:human},
    assistant:{publicBase:base,
      oauth:{issuer:origin,introspection_endpoint:origin+'/introspect',client_id:'fixture',client_secret:secret},
      workflow:{endpoint:origin+'/v1/workflows/run',key:workflowKey},
      connections:clients.map(id=>({advisor:'human_web',id,customers:'all',max_mode:'propose',
        ...(['chatgpt','claude'].includes(id)?{oauth:{client_id:id,subject:'fixture'}}:{token:keys[id]})}))}});
  const list={jsonrpc:'2.0',id:1,method:'tools/list'};
  const challenge=await post(resource,undefined,list);
  assert.equal(challenge.status,401);
  const url=challenge.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
  assert.equal(url,base+'/.well-known/oauth-protected-resource/crm-agent-mcp');
  const metadata=await (await fetch(url,{redirect:'error'})).json();
  assert.equal(metadata.resource,resource);
  assert.deepEqual(metadata.authorization_servers,[origin]);
  for(const client of clients){
    assert.equal(endpoint('https://crm.example/tenant',client),'https://crm.example/tenant/crm-agent-mcp');
    const change=mode=>api('connections/'+client,{mode});
    const token=keys[client];
    const call=async(name,args)=>{
      const {result}=await request(resource,token,{...list,method:'tools/call',params:{name,arguments:args}});
      assert.ok(!result.isError);
      return result.structuredContent;
    };
    await change('read');
    assert.equal((await request(resource,token,list)).result.tools.length,4);
    const {selection_id}=(await call('find_customers',{query:'1001'})).items[0];
    assert.equal((await call('customer_brief',{selection_id})).phone_last4,'1001');
    await change('propose');
    const {proposal_id,review_url}=await call('propose_followup',{request_id:randomUUID(),selection_id,text:'合成建议'});
    assert.equal(review_url,base+'/#inbox/proposal/'+proposal_id);
    const path='proposals/'+proposal_id;
    const {revision}=await api(path+'/preview',{});
    await api(path+'/confirm',{revision,confirmed:true});
    assert.equal((await call('proposal_status',{proposal_id})).status,'verified');
    await change('off');
    assert.equal((await post(resource,token,list)).status,401);
    console.log('PASS',client,'simulated HTTPS client, confirmation, status, revoke');
  }
  const result=await api('workflow',{text:'合成活动通知',confirmed:true});
  assert.equal(result.draft,'合成活动通知草稿');
  assert.equal(drafts,1);
  assert.equal(introspections,12);
  console.log('PASS local OAuth introspection, protected resource metadata, Dify draft');
}finally{
  await handle?.close();
  server.close();server.closeAllConnections();
}
