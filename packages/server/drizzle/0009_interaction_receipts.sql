-- Keep the operation identity after intentional deletion of any of its records.
CREATE TABLE crm_interaction_receipts (
  request_id uuid PRIMARY KEY,
  request_hash text NOT NULL,
  interaction_id uuid NOT NULL,
  followup_id uuid,
  kjgx_job_id uuid
);
