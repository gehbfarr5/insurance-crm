import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {buildApp} from '../app.js';
import {cardImage} from '../services/family-card-ocr.js';

// An empty 80x80 canvas. No family card data or EXIF.
const image = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCABQAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJVAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//Z';
const fields = {name:'林样例',gender:'女',mobile:'13800000001',birthday:'1949-12-31',
  identity_number:['110105','19491231','002X'].join(''),address:'示例村第3组1号'};
const lines = ['投保人姓名：林样例','性别：□男 ☑女','手机：13800000001','身份证号：'+fields.identity_number,
  '生日：1949年12月31日','常住地址：示例村','第3组1号','保费：123元','家庭成员','配偶：林家属'];
const evidence = {name:[1],gender:[2],mobile:[3],identity_number:[4],birthday:[5],address:[6,7]};
const model = {...fields,review_status:'PENDING_USER_CONFIRMATION',primary_confirmed:true,evidence};
const input = {image,provider:'custom',full_image_authorized:true,model_authorized:true};
const auth = {human_a:'synthetic-a',human_b:'synthetic-b',agent:'synthetic-agent'};

let root:string, cli:string;
let crm:Awaited<ReturnType<typeof buildApp>>;
function fakeOcr(code:string) {
  writeFileSync(cli,'#!/usr/bin/env node\n'+code,{mode:0o700});
}
function setupOcr() {
  const out = JSON.stringify({ok:true,words_result:lines.map(words=>({words})),words_result_num:lines.length});
  fakeOcr([
    "if (process.argv[2]!=='--stdin-image'||process.env.CRM_MODEL_KEY||process.env.ID_VAULT_ENC_KEY_HEX) process.exit(2);",
    "const bytes=require('node:fs').readFileSync(0);",
    "if (bytes.readUInt16BE(0)!==0xffd8) process.exit(3);",
    'console.log('+JSON.stringify(out)+');',
  ].join('\n'));
}
const response = () => new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(model)}}]}));
const chat = vi.fn(async (_endpoint:unknown,_init:RequestInit)=>response());
function call(action:string, payload?:object, token:string=auth.human_a) {
  return crm.app.inject({method:payload?'POST':'GET',url:'/api/v1/family-card/'+action,
    headers:{authorization:'Bearer '+token},payload});
}
async function draft() {
  const res=await call('recognize',input);
  expect(res.statusCode).toBe(200);
  return res.json().draft_id as string;
}
async function review() {
  const draft_id=await draft();
  const res=await call('check',{draft_id,fields});
  expect(res.json()).toEqual({duplicates:[],review_id:expect.any(String)});
  return {draft_id,fields,review_id:res.json().review_id as string};
}

beforeEach(async()=>{
  root=mkdtempSync(join(tmpdir(),'synthetic-family-'));
  cli=join(root,'ocr');
  setupOcr();
  vi.stubEnv('CRM_FAMILY_CARD_OCR_CLI',cli);
  vi.stubEnv('CRM_FAMILY_CARD_MODELS','custom');
  vi.stubEnv('CRM_MODEL_NAME','local-contract');
  vi.stubEnv('CRM_MODEL_ENDPOINT','http://127.0.0.1:10012/mock');
  vi.stubEnv('CRM_MODEL_KEY','fixture');
  vi.stubEnv('ID_VAULT_ENC_KEY_HEX',randomBytes(32).toString('hex'));
  vi.stubEnv('ID_VAULT_HMAC_KEY_HEX',randomBytes(32).toString('hex'));
  chat.mockClear();
  vi.stubGlobal('fetch',chat);
  crm=await buildApp({authMode:'bearer',storage:'memory',agentKeys:auth});
});
afterEach(async()=>{
  vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();
  await crm.close();rmSync(root,{recursive:true});
});

describe('family card intake · one card, one reviewed CRM contact',()=>{
  it('accepts only bounded canvas JPEG frames',()=>{
    const original=cardImage(image)!;
    expect(original.length).toBeGreaterThan(0);
    const large=Buffer.from(original);
    large.writeUInt16BE(6000,large.indexOf(Buffer.from([255,192]))+5);
    for(const bad of [image+'!','data:image/png;base64,abc','data:image/jpeg;base64,'+large.toString('base64'),image.slice(0,-12)]){
      expect(cardImage(bad)).toBeNull();
    }
  });
  it('is off without service, approved models, or dedicated vault configuration',async()=>{
    for(const key of ['CRM_FAMILY_CARD_OCR_CLI','CRM_FAMILY_CARD_MODELS','ID_VAULT_ENC_KEY_HEX']){
      const previous=process.env[key];
      vi.stubEnv(key,'');
      expect((await call('status')).json()).toMatchObject({enabled:false,providers:[]});
      expect((await call('recognize',input)).statusCode).toBe(503);
      vi.stubEnv(key,previous);
    }
    expect(chat).not.toHaveBeenCalled();
  });
  it('requires the advisor, authorization for both stages and approved model, without generic create bypass',async()=>{
    expect((await call('status',undefined,'')).statusCode).toBe(401);
    expect((await call('recognize',input,auth.agent)).statusCode).toBe(403);
    for(const change of [{model_authorized:false},{full_image_authorized:false},{provider:'deepseek'},{image:'not-a-photo'}]){
      expect((await call('recognize',{...input,...change})).statusCode).toBe(400);
    }
    const direct=await crm.app.inject({url:'/api/v1/customers',method:'POST',headers:{authorization:'Bearer '+auth.human_a},
      payload:{name:fields.name,source_type:'family_card_ocr'}});
    expect(direct.statusCode).toBe(400);
    expect(chat).not.toHaveBeenCalled();
  });
  it('executes the stdin contract, redacts unrelated rows and sends no image or credentials to the model',async()=>{
    const res=await call('recognize',input);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toMatchObject({fields,warnings:[],review_status:'PENDING_USER_CONFIRMATION'});
    expect(res.body).not.toMatch(/words_result|林家属|保费|evidence/);
    const request=JSON.parse(String(chat.mock.calls[0][1].body));
    expect(request.model).toBe('local-contract');
    expect(request.messages[1].content).not.toMatch(/data:image|合成凭据|林家属|123元|synthetic-a/);
    expect(await crm.store.searchCustomers({query:fields.name})).toMatchObject({total:0});
  });
  it('handles transport and response errors without leaking provider text or running a fallback',async()=>{
    for(const failure of ["console.error('林样例');process.exit(1)","console.log('林样例')","console.log(JSON.stringify({ok:false}))"]){
      fakeOcr(failure);
      const res=await call('recognize',input);
      expect(res.statusCode).toBe(502);expect(res.body).not.toContain('林样例');
    }
    expect(chat).not.toHaveBeenCalled();
    setupOcr();chat.mockRejectedValueOnce(new Error('敏感内容'));
    const res=await call('recognize',input);
    expect(res.statusCode).toBe(502);expect(res.body).not.toContain('敏感内容');
    expect(chat).toHaveBeenCalledTimes(1);
  });
  it('binds review to one actor and validated exact fields, invalidates stale checks and expires private tickets',async()=>{
    const r=await review();
    const write={...r,review_status:'USER_CONFIRMED'};
    expect((await call('commit',r)).statusCode).toBe(400);
    expect((await call('commit',write,auth.human_b)).statusCode).toBe(410);
    expect((await call('commit',{...write,fields:{...fields,address:'其他住址'}})).statusCode).toBe(409);
    expect((await call('check',{draft_id:r.draft_id,fields:{...fields,gender:'男'}})).statusCode).toBe(422);
    expect((await call('commit',write)).statusCode).toBe(409);
    const next=await review();
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+31*60000);
    expect((await call('commit',{...next,review_status:'USER_CONFIRMED'})).statusCode).toBe(410);
    expect((await crm.store.searchCustomers({query:fields.name})).total).toBe(0);
  });
  it('requires successful duplicate lookup and rechecks immediately before creation',async()=>{
    const draft_id=await draft();
    vi.spyOn(crm.store,'findFamilyCardDuplicates').mockRejectedValueOnce(new Error(fields.identity_number));
    const failed=await call('check',{draft_id,fields});
    expect(failed.statusCode).toBe(503);expect(failed.body).not.toContain(fields.identity_number);
    const {review_id}=(await call('check',{draft_id,fields})).json();
    await crm.store.createCustomer({name:'另一个人',primary_phone:fields.mobile,source_type:'manual'},{actorId:'human_a',actorType:'human'});
    const result=await call('commit',{draft_id,review_id,fields,review_status:'USER_CONFIRMED'});
    expect(result.statusCode).toBe(409);expect(result.json().write_state).toBe('not_committed');
    expect((await call('check',{draft_id,fields})).json()).toEqual({duplicates:[
      {id:expect.any(String),name:'另一个人',phone_tail:'0001'}]});
  });
  it('preserves edits, verifies all saved values and returns one receipt on duplicate submission',async()=>{
    const draft_id=await draft();
    const edited={...fields,address:'已核对的村组地址',birthday:'',mobile:'+86 138-0000-0001'};
    const {review_id}=(await call('check',{draft_id,fields:edited})).json();
    const save={draft_id,fields:edited,review_id,review_status:'USER_CONFIRMED'};
    const create=vi.spyOn(crm.store,'createCustomer');
    const res=await call('commit',save);
    expect(res.statusCode).toBe(200);
    expect((await call('commit',save)).json()).toEqual(res.json());
    expect(create).toHaveBeenCalledTimes(1);
    const {customer}=await crm.store.getCustomer360(res.json().customer_id);
    expect(customer).toMatchObject({name:fields.name,primary_phone:fields.mobile,gender:'女',address:edited.address,
      source_type:'family_card_ocr',birthday:null,birthday_source:'unknown',id_no_checksum_ok:true});
    expect(JSON.stringify(customer)).not.toContain(fields.identity_number);
    expect((await call('check',{draft_id:await draft(),fields})).json().duplicates).toHaveLength(1);
  });
  it('recovers a lost readback without issuing another create',async()=>{
    const r=await review();
    const create=vi.spyOn(crm.store,'createCustomer');
    vi.spyOn(crm.store,'getDecryptedIdMap').mockResolvedValueOnce(new Map());
    const res=await call('commit',{...r,review_status:'USER_CONFIRMED'});
    expect(res.statusCode).toBe(409);expect(res.json().write_state).toBeUndefined();
    expect((await call('readback',r)).json().customer_id).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('never repeats an uncertain write or returns a false success',async()=>{
    const r=await review();
    const create=vi.spyOn(crm.store,'createCustomer').mockRejectedValueOnce(new Error(fields.identity_number));
    const write={...r,review_status:'USER_CONFIRMED'};
    const first=await call('commit',write);
    expect(first.statusCode).toBe(503);expect(first.body).not.toContain(fields.identity_number);
    expect((await call('commit',write)).statusCode).toBe(409);
    expect((await call('readback',r)).statusCode).toBe(409);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
