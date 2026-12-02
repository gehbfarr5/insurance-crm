CREATE TABLE crm_saved_screenings (
  id uuid PRIMARY KEY,
  actor_id text NOT NULL,
  name text NOT NULL,
  filters jsonb NOT NULL,
  selection_key text NOT NULL,
  customer_ids uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_saved_screenings_actor_date ON crm_saved_screenings (actor_id, created_at DESC, id);
