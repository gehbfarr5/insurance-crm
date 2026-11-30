CREATE TABLE crm_call_intake_receipts (
  source_call_id text PRIMARY KEY,
  request_hash text NOT NULL,
  -- Intentionally retain the receipt if the original interaction is deleted.
  interaction_id uuid NOT NULL
);
