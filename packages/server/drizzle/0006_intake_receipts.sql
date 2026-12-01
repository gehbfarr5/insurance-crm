CREATE TABLE crm_intake_drafts (
  id uuid PRIMARY KEY,
  actor_id text NOT NULL,
  revision integer NOT NULL,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE crm_intake_receipts (
  draft_id uuid NOT NULL REFERENCES crm_intake_drafts(id),
  item_id uuid NOT NULL,
  result jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (draft_id, item_id)
);
