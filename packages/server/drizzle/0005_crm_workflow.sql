ALTER TABLE campaigns DROP CONSTRAINT campaigns_status_check;
ALTER TABLE campaigns ADD CONSTRAINT campaigns_status_check CHECK (status IN ('draft','active','completed','archived','cancelled'));
ALTER TABLE campaigns ADD COLUMN cancellation_reason text, ADD COLUMN cancellation_source text, ADD COLUMN event_binding jsonb;
CREATE UNIQUE INDEX crm_campaign_event_occurrence_uq ON campaigns
  ((event_binding->>'calendar_id'), (event_binding->>'event_uid'), (COALESCE(event_binding->>'recurrence_id', '')))
  WHERE event_binding IS NOT NULL;

CREATE TABLE crm_memos (
  id uuid PRIMARY KEY,
  customer_id uuid REFERENCES customers(id) ON DELETE CASCADE,
  interaction_id uuid UNIQUE REFERENCES interactions(id) ON DELETE CASCADE,
  title text NOT NULL, body text, recorded_by_actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((customer_id IS NULL AND interaction_id IS NULL AND body IS NOT NULL)
      OR (customer_id IS NOT NULL AND interaction_id = id AND interaction_id IS NOT NULL AND body IS NULL))
);
CREATE INDEX crm_memos_recent ON crm_memos (created_at DESC, id DESC);

CREATE TABLE crm_interaction_annotations (
  id uuid PRIMARY KEY, interaction_id uuid NOT NULL REFERENCES interactions(id) ON DELETE CASCADE,
  text text NOT NULL, recorded_by_actor text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_annotations_interaction ON crm_interaction_annotations (interaction_id, created_at);

CREATE TABLE crm_member_reviews (
  interaction_id uuid PRIMARY KEY REFERENCES interactions(id) ON DELETE RESTRICT,
  member_id uuid NOT NULL REFERENCES campaign_members(id) ON DELETE CASCADE,
  followup_id uuid REFERENCES followups(id) ON DELETE RESTRICT,
  request_hash text NOT NULL,
  has_quote boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_reviews_member ON crm_member_reviews (member_id, created_at DESC);

ALTER TABLE interactions ADD COLUMN external_sync_allowed boolean NOT NULL DEFAULT true,
  ADD COLUMN record_kind text CHECK (record_kind IN ('customer_memo','member_review'));
ALTER TABLE followups ADD COLUMN external_sync_allowed boolean NOT NULL DEFAULT true;
