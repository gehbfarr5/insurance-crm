import { PriorAcceptanceSchema, type AuditLogEntry, type CampaignMember, type Interaction, type InviteReply, type PriorAcceptance } from '@insurance-crm/shared';
import { z } from 'zod';
import { ValidationError } from './store-errors.js';

// Effective time is separate from the monotonically increasing member version.
// A manual edit takes effect when made and has no source interaction.
const source = z.object({at:z.string().datetime(), interaction_id:z.string().uuid().nullable()});
type Source = z.infer<typeof source>;
type ReplyLink = {interaction_id:string; reply:InviteReply; occurred_at:string};
export type ReplyChange = {
  interaction_id:string; occurred_at:string; reply:InviteReply; previous_reply:InviteReply | null;
  applied_to_member:boolean; reply_source:Source;
};

function previousSource(previous:CampaignMember | undefined, recorded:unknown, latest?:ReplyLink): Source | undefined {
  if (recorded !== undefined) return source.parse(recorded);
  if (!previous) return;

  // 2.0 stored the member and links without provenance. Use the latest matching
  // fact. A differing member value may be a manual correction, so do not infer
  // an earlier time for it or silently rewrite it from historical calls.
  if (latest && latest.reply === previous.invite_reply) {
    return {at:latest.occurred_at, interaction_id:latest.interaction_id};
  }
  if (latest || previous.invite_reply) return {at:previous.updated_at, interaction_id:null};
}

export function projectCampaignReply(
  plan:CampaignMember, previous:CampaignMember | undefined, call:Interaction, reply:InviteReply,
  recorded:unknown, links:ReplyLink[], // newest first
  rescheduledAt?: string,
) {
  const current = previousSource(previous, recorded, links[0]);
  const prior = links.find(link => link.interaction_id===call.id);
  const evidence = {
    interaction_id:call.id, occurred_at:call.occurred_at, reply, previous_reply:prior?.reply ?? null,
  };
  // Backfilled calls remain evidence of that call, never confirmation of a
  // schedule the customer had not yet been offered, even after a second move.
  if (rescheduledAt && (Date.parse(call.occurred_at) < Date.parse(rescheduledAt)
      || Date.parse(call.created_at) < Date.parse(rescheduledAt))) {
    return {
      member:previous ? {...previous, updated_at:plan.updated_at} : {...plan, invite_reply:null},
      change:{...evidence, applied_to_member:false, reply_source:current ?? {at:rescheduledAt, interaction_id:null}},
    };
  }
  if (previous && current) {
    const elapsed = Date.parse(call.occurred_at) - Date.parse(current.at);
    // At the same instant a second new call is ordered by the explicit member
    // version. Correcting an older link must not take ownership back.
    const historical = elapsed < 0 || (elapsed === 0 && current.interaction_id !== call.id &&
      (prior !== undefined || current.interaction_id === null));
    if (historical) return {
      member:{...previous, updated_at:plan.updated_at},
      change:{...evidence, applied_to_member:false, reply_source:current},
    };
  }
  return {
    member:plan,
    change:{...evidence, applied_to_member:true, reply_source:{at:call.occurred_at, interaction_id:call.id}},
  };
}

export function acceptanceHistory(logs: Pick<AuditLogEntry,'entity_id'|'metadata'>[]) {
  const history = new Map<string, PriorAcceptance[]>();
  const current = new Map<string,string>();
  // Follow the effective reply source by member version. A later backfill or
  // an unrelated invitation note must not become the quote for an older slot.
  const evidence=logs.filter(a=>a.metadata.prior_acceptance || a.metadata.reply_source)
    .sort((a,b)=>String(a.metadata.member_version).localeCompare(String(b.metadata.member_version)));
  for (const {entity_id, metadata} of evidence) {
    if (!entity_id) continue;
    if (metadata.prior_acceptance) {
      const items = history.get(entity_id) ?? [];
      const previous=PriorAcceptanceSchema.parse(metadata.prior_acceptance);
      const interaction_id=current.get(entity_id);
      items.push(interaction_id?{...previous,interaction_id}:previous);
      history.set(entity_id, items);
    }
    const next=source.parse(metadata.reply_source).interaction_id;
    if(next)current.set(entity_id,next);
    else current.delete(entity_id);
  }
  for (const items of history.values()) items.reverse();
  return {history,current};
}

export function guardLinkedReply(linked:boolean) {
  if (linked) throw new ValidationError('该通话已登记场次答复，请在原通话或活动成员中更正，不能直接删除');
}
