CREATE TABLE google_write_attempts (
  channel text PRIMARY KEY CHECK (channel IN ('contacts', 'calendar', 'tasks')),
  operation_id uuid NOT NULL,
  operation text NOT NULL,
  started_at timestamptz NOT NULL
);
