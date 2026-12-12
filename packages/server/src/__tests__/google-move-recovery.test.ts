import { MUSE_REMINDER_LISTS } from '@insurance-crm/shared';
import { expect, it } from 'vitest';
import { IdVault } from '../crypto/id-vault.js';
import { GoogleSyncService } from '../services/google-sync.js';
import { DEMO_IDS } from '../services/seed-demo.js';
import { InMemoryDemoStore } from '../services/store.js';

const actor={actorType:'human',actorId:'fixture-google-task'} as const;

it.each(['absent','moved','deleted','incomplete'] as const)('does not propagate a Google %s item to the original Apple reminder',async mode=>{
  const store=new InMemoryDemoStore(new IdVault('11'.repeat(32),'22'.repeat(32)));
  const task=await store.upsertFollowup({customer_id:DEMO_IDS.cust1,title:'合成回电',status:'open',
    icloud_reminder_id:'original-apple',sync_state:'in_sync'},actor);
  const link=await store.upsertExternalLink({customer_id:task.customer_id,system:'google_task',external_id:'google-original',
    secondary_key:task.id,remote_etag:'previous',last_synced_hash:null,last_synced_payload:{list_id:'work'},
    sync_status:'linked',last_synced_at:null});
  const sync=new GoogleSyncService(store,{
    enabled:true,tasksWriteEnabled:true,clientId:'example',clientSecret:'example',refreshToken:'example',
    fetchImpl:async(input,init)=>{
      const url=new URL(String(input));
      if (url.pathname==='/token') return Response.json({access_token:'fixture'});
      if ((init?.method ?? 'GET') !== 'GET') throw new Error('unexpected write');
      const second = url.searchParams.has('pageToken');
      if (url.pathname.endsWith('/@me/lists')) return Response.json(second
        ? {items:[{title:MUSE_REMINDER_LISTS.personal,id:'other'}]}
        : {items:[{title:MUSE_REMINDER_LISTS.work,id:'work'}],nextPageToken:'lists-2'});
      if (url.pathname.endsWith('/work/tasks')) return Response.json(mode==='absent'?{}:{items:[{id:link.external_id,deleted:true}]});
      if (url.pathname.endsWith('/other/tasks')) {
        if (!second) return Response.json({items:[],nextPageToken:'page-2'});
        if (mode==='incomplete') return Response.json({}, {status:503});
        return Response.json({items:mode==='moved'?[{id:'new-id',notes:'FollowupID: '+task.id,status:'needsAction'}]:[]});
      }
      throw new Error('unexpected request');
    },
  });
  const run=()=>sync.syncFollowupsToGoogleTasks(actor,task.id);
  if (mode==='incomplete') await expect(run()).rejects.toThrow();
  else {
    const result=await run();
    expect(result.skipped_user_deleted).toBe(mode==='deleted'?1:0);
    if (mode!=='deleted') expect(result.errors.length).toBeGreaterThan(0);
    expect((await run()).pushed).toBe(0);
  }
  expect(await store.getFollowup(task.id)).toMatchObject({status:'open',icloud_reminder_id:'original-apple',sync_state:'in_sync'});
  expect((await store.listExternalLinks()).find(row=>row.id===link.id)?.sync_status).toBe(mode==='deleted'?'unlinked':'linked');
});
