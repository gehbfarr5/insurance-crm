ALTER TABLE crm_wechat_watched_groups
  ADD COLUMN IF NOT EXISTS allowed_senders jsonb NOT NULL DEFAULT '[]'::jsonb;
