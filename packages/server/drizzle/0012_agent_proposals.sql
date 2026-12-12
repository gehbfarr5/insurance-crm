-- Selections are short-lived, scoped references, never copies of contact details.
CREATE TABLE IF NOT EXISTS crm_agent_selections (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  customer_id uuid NOT NULL,
  identity_mark text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS crm_agent_selections_expiry ON crm_agent_selections (expires_at);

-- Keep advisor revisions separate from the storage generation. Competing app
-- instances must claim the same immutable execution plan before any CRM writes.
CREATE TABLE IF NOT EXISTS crm_agent_proposals (
  id uuid PRIMARY KEY,
  advisor text NOT NULL,
  connection text NOT NULL,
  external boolean NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  generation integer NOT NULL DEFAULT 0,
  data jsonb NOT NULL,
  UNIQUE (advisor, connection, external, request_id)
);
CREATE INDEX IF NOT EXISTS crm_agent_proposals_inbox ON crm_agent_proposals (advisor, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS crm_assistant_connections (
  advisor text NOT NULL,
  connection text NOT NULL,
  fingerprint text NOT NULL,
  mode text NOT NULL CHECK(mode IN ('off','read','propose')),
  last_seen timestamptz,
  last_query timestamptz,
  last_proposal timestamptz,
  last_receipt timestamptz,
  PRIMARY KEY(advisor,connection)
);

-- Don't occupy a pool connection while re-reading the CRM and committing
-- through its own transactions. An interrupted claim is reclaimable.
CREATE TABLE IF NOT EXISTS crm_agent_claims (
  customer_id uuid PRIMARY KEY,
  token uuid NOT NULL,
  expires_at timestamptz NOT NULL
);
