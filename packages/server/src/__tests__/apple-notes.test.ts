import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';

const advisor = { authorization: 'Bearer fixture-human' };
const workerKey = 'fixture-notes-worker';
const machine = { authorization: 'Bearer ' + workerKey };
const folder = 'iCloud · 合成工作备忘';
const title = '合成话术';
const body = '这周末方便吗？';
const workerPrefix = '/notes-worker/v1';

describe('Mac Apple Notes via confirmed CRM intake', () => {
  it('creates, edits and deletes the same native note, separately reading each result and rejecting stale versions', async () => {
    const h = await buildApp({ storage:'memory', authMode:'bearer', notesWorkerToken:workerKey,
      agentKeys:{human_test:'fixture-human', helper:'fixture-agent'} });
    const post = (url: string, payload: Record<string, unknown>, headers = advisor) =>
      h.app.inject({ method:'POST', url, headers, payload });
    const claim = () => post(workerPrefix + '/claim', {}, machine);
    const finish = (id: string, result: Record<string, unknown>) =>
      post(workerPrefix + '/result', {id, result}, machine);
    async function job(op: string) {
      for (let n = 0; n < 100; n++) {
        const next = (await claim()).json().job;
        if (next) {
          expect(next.command.op).toBe(op);
          return next;
        }
        await delay(2);
      }
      throw new Error('missing worker job: ' + op);
    }
    async function reply(op: string, result: Record<string, unknown>) {
      const next = await job(op);
      expect((await finish(next.id, result)).statusCode).toBe(200);
      return next.command;
    }
    const preview = (item: Record<string, unknown>) => post('/api/v1/intake/preview', {
      text:'仅处理已指定的合成备忘', items:[{destination:'apple_note', ...item}],
    });
    const send = (draft: {draft_id: string; revision: number; items: {id:string}[]}) =>
      post('/api/v1/intake/confirm', {draft_id:draft.draft_id, revision:draft.revision,
        confirmed:true, item_ids:[draft.items[0]!.id]});
    const idExample = randomUUID();
    try {
      expect((await post(workerPrefix + '/claim', {})).statusCode).toBe(401);
      expect((await post(workerPrefix + '/claim', {script:'forbidden'}, machine)).statusCode).toBe(400);
      expect((await h.app.inject({method:'GET',url:'/api/v1/apple-notes/'+idExample,headers:machine})).statusCode).toBe(401);
      expect((await h.app.inject({method:'GET',url:'/api/v1/apple-notes/'+idExample,headers:{authorization:'Bearer fixture-agent'}})).statusCode).toBe(403);
      expect((await preview({operation:'create', title, body})).json().items[0]).toMatchObject({ready:false});
      expect((await claim()).json().job).toBeNull();

      const creating = preview({operation:'create', title, body});
      await reply('probe', {status:'ready', folder});
      const create = (await creating).json();
      const noteId = create.items[0].id;
      expect(create.items[0]).toMatchObject({ready:true, target_label:folder + ' · 新建 · ' + title});
      const first = {status:'present', note_id:noteId, native_id:'x-coredata://synthetic/ICNote/1',
        title, body, etag:'v1', folder};
      const created = send(create);
      expect(await reply('create', first)).toEqual({op:'create', note_id:noteId, request_id:noteId, title, body});
      expect(await reply('get', first)).toEqual({op:'get',note_id:noteId});
      expect((await created).json().items[0]).toMatchObject({status:'verified',record_id:noteId});
      expect((await send(create)).json().items[0].status).toBe('verified');
      expect((await claim()).json().job).toBeNull();

      const getting = h.app.inject({method:'GET',url:'/api/v1/apple-notes/'+noteId,headers:advisor}).then(r=>r.json());
      await reply('get', first);
      expect(await getting).toEqual(first);

      const updating = preview({operation:'update', target_id:noteId, body:'改约周日。'});
      await reply('get', first);
      const update = (await updating).json();
      expect(update.items[0]).toMatchObject({before:{title, body}, etag:'v1'});
      const confirmed = send(update);
      const second = {...first, body:'改约周日。', etag:'v2'};
      expect(await reply('update', second)).toMatchObject({note_id:noteId, expected_etag:'v1', request_id:update.items[0].id});
      await reply('get', second);
      expect((await confirmed).json().items[0].status).toBe('verified');

      const stale = preview({operation:'delete',target_id:noteId,etag:'v1'});
      await reply('get', second);
      expect((await stale).json().items[0]).toMatchObject({ready:false});
      const deleting = preview({operation:'delete',target_id:noteId,etag:'v2'});
      await reply('get', second);
      const removal = (await deleting).json();
      expect(removal.items[0]).toMatchObject({ready:true, before:{title, body:second.body}});
      const removed = send(removal);
      const absent = {status:'absent', note_id:noteId, folder};
      expect(await reply('delete', absent)).toMatchObject({note_id:noteId,expected_etag:'v2',request_id:removal.items[0].id});
      await reply('get', absent);
      expect((await removed).json().items[0]).toMatchObject({status:'verified',record_id:noteId});
      const forbidden = await post('/api/v1/intake/preview', {text:'合成', items:[{destination:'icloud_reminder',operation:'delete',title}]});
      expect(forbidden.statusCode).toBe(400);
    } finally {await h.close();}
  });

  it('keeps an uncertain Mac write pending; reconcile reads the stable ID without creating again', async () => {
    const h = await buildApp({storage:'memory',authMode:'bearer',notesWorkerToken:workerKey,agentKeys:{human_test:'fixture-human'}});
    const post = (url:string,payload: Record<string, unknown>,headers=advisor)=>
      h.app.inject({method:'POST',url,headers,payload});
    async function respond(op:string,result:Record<string,unknown>) {
      const deadline=Date.now()+1000;
      while (Date.now()<deadline) {
        const job=(await post(workerPrefix+'/claim',{},machine)).json().job;
        if(job) {
          expect(job.command.op).toBe(op);
          expect((await post(workerPrefix+'/result',{id:job.id,result},machine)).statusCode).toBe(200);
          return;
        }
        await delay(2);
      }
      throw new Error('missing job '+op);
    }
    try {
      await post(workerPrefix+'/claim',{},machine);
      const drafting=post('/api/v1/intake/preview',{text:'合成',items:[{destination:'apple_note',title,body}]});
      await respond('probe',{status:'ready',folder});
      const draft=(await drafting).json();
      const noteId=draft.items[0].id;
      const input={draft_id:draft.draft_id,revision:draft.revision,confirmed:true,item_ids:[noteId]};
      const committing=post('/api/v1/intake/confirm',input);
      await respond('create',{status:'error',message:'工作机在写后中断，待核对'});
      expect((await committing).json().items[0].status).toBe('needs_review');
      expect((await post('/api/v1/intake/confirm',input)).json().items[0].status).toBe('needs_review');
      const recovery=post('/api/v1/intake/'+draft.draft_id+'/reconcile',{});
      await respond('get',{status:'present',note_id:noteId,native_id:'fixture-native',etag:'v1',title,body,folder});
      expect((await recovery).json().items[0]).toMatchObject({status:'verified',record_id:noteId});
    } finally {await h.close();}
  });
});

describe('Seoul managed Apple Notes', () => {
  it('reads current cloud originals, verifies a confirmed create and isolates Notes outages from Today',async()=>{
    const calls:string[]=[];
    const source = { title, body, folder, etag:'cloud-v1', modified_at:'2026-12-02T02:00:00Z' };
    let originalId:string | undefined;
    let available=true;
    const transport:typeof fetch = async(url,init)=>{
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer notes-only');
      if (!available) return Response.json({error:'NOTES_UNAVAILABLE'}, {status:503});
      if (String(url).endsWith('/notes/managed')) {
        return Response.json({items:originalId ? [{...source,note_id:originalId}] : []});
      }
      const cmd = JSON.parse(String(init?.body));
      calls.push(cmd.op);
      if (cmd.op==='probe') return Response.json({status:'ready',folder,scope:'a'.repeat(64)});
      if (cmd.op==='create') {
        expect(cmd.expected_scope).toBe('a'.repeat(64));
        expect(cmd.title).toBe(title);
        expect(cmd.body).toBe(body);
        originalId=cmd.note_id;
      }
      if (!originalId || cmd.note_id!==originalId) return Response.json({error:'UNBOUND_NOTE'},{status:404});
      return Response.json({status:'present',folder,title,body:source.body,etag:source.etag,native_id:'native-fixture',note_id:originalId});
    };
    const h = await buildApp({storage:'memory',authMode:'bearer',agentKeys:{human_test:'fixture-human',helper:'fixture-agent'},
      notesBridgeUrl:'http://bridge.test',notesBridgeToken:'notes-only',notesFetch:transport});
    const list = (headers=advisor) => h.app.inject({method:'GET',url:'/api/v1/apple-notes',headers});
    try {
      expect((await list({authorization:'Bearer fixture-agent'})).statusCode).toBe(403);
      expect((await list()).json()).toEqual({items:[]});
      const preview=(await h.app.inject({method:'POST',url:'/api/v1/intake/preview',headers:advisor,
        payload:{text:'保存合成话术',items:[{destination:'apple_note',operation:'create',title,body}]}})).json();
      expect(preview.items[0]).toMatchObject({ready:true});
      const confirmed = await h.app.inject({method:'POST',url:'/api/v1/intake/confirm',headers:advisor,
        payload:{draft_id:preview.draft_id,revision:preview.revision,confirmed:true,item_ids:[preview.items[0].id]}});
      expect(confirmed.json().items[0]).toMatchObject({status:'verified',record_id:originalId});
      expect(calls).toEqual(['probe','create','get']);
      source.body = '手机改过的合成话术';
      source.etag = 'cloud-v2';
      expect((await list()).json().items).toEqual([{...source,note_id:originalId}]);
      const unknown = await h.app.inject({method:'GET',url:'/api/v1/apple-notes/'+randomUUID(),headers:advisor});
      expect(unknown.statusCode).toBe(503);
      available=false;
      expect((await list()).statusCode).toBe(503);
      const today=await h.app.inject({method:'GET',url:'/api/v1/today?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z',headers:advisor});
      expect(today.statusCode).toBe(200);
    } finally {await h.app.close();}
  });
});
