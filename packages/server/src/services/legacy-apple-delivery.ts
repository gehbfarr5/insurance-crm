import type {AppleDelivery} from '@insurance-crm/shared';
import {createHash} from 'node:crypto';
import type {AppleDeliveryJournal, DeliverySeed} from './apple-deliveries.js';
import type {ActorContext} from './store.js';

// Native writes and all retries for the same CRM revision use the same operation ID.
export function deliverySeed(actor: ActorContext, destination: string, operation: string, target: string,
  key: unknown[], after?: Record<string,unknown>, before?: Record<string,unknown>): DeliverySeed {
  const bits = createHash('sha256').update(JSON.stringify([destination, ...key])).digest().subarray(0,16);
  bits[6] = (bits[6]! & 0x0f) | 0x50;
  bits[8] = (bits[8]! & 0x3f) | 0x80;
  const hex = bits.toString('hex');
  const id = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
  return {id,source: actor.actorType==='sync_daemon'?'background':'direct',actorId:actor.actorId,
    actorType:actor.actorType,destination,operation,target,before,after};
}

export async function claimAppleWrite(journal: AppleDeliveryJournal | undefined, seed:DeliverySeed) {
  if (journal && !await journal.claimLegacy(seed)) {
    throw new Error('同一版本已有写入记录，请先读回原件核对');
  }
}

export function seedFromLog(row:AppleDelivery):DeliverySeed {
  return {id:row.id,groupId:row.group_id,source:row.source,destination:row.destination,operation:row.operation,
    actorId:row.actor_id,actorType:row.actor_type,target:row.target,before:row.before,after:row.after,reconcileKind:row.reconcile_kind};
}
