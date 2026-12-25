CREATE TABLE IF NOT EXISTS crm_wechat_watched_groups (
  chat_username text PRIMARY KEY,
  chat_name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  last_scanned_timestamp bigint NOT NULL DEFAULT 0,
  last_scanned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS crm_wechat_opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedup_key text NOT NULL UNIQUE,
  chat_username text NOT NULL,
  chat_name text NOT NULL,
  source_msg_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  source_excerpt text NOT NULL DEFAULT '',
  has_key_image boolean NOT NULL DEFAULT false,
  category text NOT NULL DEFAULT 'other',
  relevance text NOT NULL DEFAULT 'medium',
  title text NOT NULL,
  summary text NOT NULL,
  event_date timestamptz,
  event_end_date timestamptz,
  registration_deadline timestamptz,
  location text,
  audience_criteria text,
  registration_type text NOT NULL DEFAULT 'info_only',
  action_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  match_criteria jsonb NOT NULL DEFAULT '{}'::jsonb,
  matched_customer_count integer NOT NULL DEFAULT 0,
  matched_customer_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending_review',
  promoted_campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL,
  calendar_sync_status text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_wechat_opportunities_status_created_idx
  ON crm_wechat_opportunities (status, created_at DESC);

CREATE INDEX IF NOT EXISTS crm_wechat_opportunities_chat_idx
  ON crm_wechat_opportunities (chat_username);
