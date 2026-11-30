ALTER TABLE interactions DROP CONSTRAINT IF EXISTS interactions_outcome_check;
ALTER TABLE interactions ADD CONSTRAINT interactions_outcome_check CHECK (
  outcome IN ('connected', 'no_answer', 'rejected', 'invited', 'attended', 'followed_up')
  OR (outcome = 'not_attended' AND channel = 'platform_event')
);

CREATE INDEX IF NOT EXISTS idx_interactions_campaign_attendance
  ON interactions (campaign_id, customer_id, created_at DESC, id DESC)
  WHERE campaign_id IS NOT NULL AND channel = 'platform_event' AND outcome IN ('attended', 'not_attended');

-- The web client retains milliseconds. Versions must advance even within one millisecond
-- or when an earlier transaction reaches the row only after a concurrent update commits.
CREATE OR REPLACE FUNCTION set_campaign_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := GREATEST(
    date_trunc('milliseconds', clock_timestamp()),
    date_trunc('milliseconds', OLD.updated_at) + INTERVAL '1 millisecond'
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_campaigns_updated_at ON campaigns;
CREATE TRIGGER trg_campaigns_updated_at BEFORE UPDATE ON campaigns
  FOR EACH ROW EXECUTE FUNCTION set_campaign_updated_at();

DROP TRIGGER IF EXISTS trg_campaign_members_updated_at ON campaign_members;
CREATE TRIGGER trg_campaign_members_updated_at BEFORE UPDATE ON campaign_members
  FOR EACH ROW EXECUTE FUNCTION set_campaign_updated_at();
