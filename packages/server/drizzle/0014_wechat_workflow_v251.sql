ALTER TABLE crm_wechat_opportunities
  ADD COLUMN IF NOT EXISTS triage_tier text NOT NULL DEFAULT 'A_advance',
  ADD COLUMN IF NOT EXISTS checkin_time text,
  ADD COLUMN IF NOT EXISTS fee_or_ticket text,
  ADD COLUMN IF NOT EXISTS required_materials text,
  ADD COLUMN IF NOT EXISTS quota_note text,
  ADD COLUMN IF NOT EXISTS poster_or_form_url text,
  ADD COLUMN IF NOT EXISTS update_kind text NOT NULL DEFAULT 'new_event',
  ADD COLUMN IF NOT EXISTS related_campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source_groups jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS crm_campaign_wechat_links (
  campaign_id uuid PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE,
  opportunity_id uuid REFERENCES crm_wechat_opportunities(id) ON DELETE SET NULL,
  source_groups jsonb NOT NULL DEFAULT '[]'::jsonb,
  source_msg_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  poster_or_form_url text,
  registration_status text NOT NULL DEFAULT 'not_registered',
  registration_note text,
  calendar_event_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
