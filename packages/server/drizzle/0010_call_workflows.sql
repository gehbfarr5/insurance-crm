-- Additive only. Existing interactions, replies and next dates remain unchanged.
ALTER TABLE followups ADD COLUMN IF NOT EXISTS due_date_only boolean NOT NULL DEFAULT false;
ALTER TABLE campaign_members ADD COLUMN IF NOT EXISTS invite_reply text;
ALTER TABLE campaign_members ADD COLUMN IF NOT EXISTS notified_at timestamptz;
ALTER TABLE crm_member_reviews ADD COLUMN IF NOT EXISTS next_action jsonb;

CREATE TABLE IF NOT EXISTS crm_call_members (
  interaction_id uuid NOT NULL REFERENCES interactions(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES campaign_members(id) ON DELETE CASCADE,
  reply text NOT NULL CHECK (reply IN ('invited', 'accepted', 'tentative', 'declined', 'withdrawn')),
  PRIMARY KEY (interaction_id, member_id)
);
CREATE INDEX IF NOT EXISTS crm_call_members_by_member ON crm_call_members(member_id);

CREATE TABLE IF NOT EXISTS crm_followup_links (
  interaction_id uuid NOT NULL REFERENCES interactions(id) ON DELETE CASCADE,
  followup_id uuid NOT NULL REFERENCES followups(id) ON DELETE CASCADE,
  PRIMARY KEY (interaction_id, followup_id)
);
CREATE INDEX IF NOT EXISTS crm_followup_links_by_task ON crm_followup_links(followup_id);

-- Receipts outlive deleted calls. A retry can never recreate a deleted call.
CREATE TABLE IF NOT EXISTS crm_workflow_receipts (
  request_id uuid PRIMARY KEY,
  request_hash text NOT NULL,
  interaction_id uuid,
  member_ids uuid[] NOT NULL DEFAULT '{}',
  followup_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
