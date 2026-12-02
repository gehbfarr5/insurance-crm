CREATE TABLE crm_apple_deliveries (
  id uuid PRIMARY KEY,
  group_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('direct','background')),
  destination text NOT NULL,
  operation text NOT NULL,
  actor_id text NOT NULL,
  actor_type text NOT NULL,
  target text NOT NULL,
  provider text,
  reconcile_kind text CHECK (reconcile_kind IN ('intake','contact_fields','campaign_binding','legacy_contact','legacy_reminder')),
  before jsonb NOT NULL DEFAULT '{}',
  after jsonb NOT NULL DEFAULT '{}',
  observed jsonb,
  status text NOT NULL CHECK (status IN ('queued','running','verified','blocked','needs_review')),
  history jsonb NOT NULL,
  work jsonb,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX crm_apple_deliveries_recent ON crm_apple_deliveries (updated_at DESC,id DESC);
CREATE INDEX crm_apple_deliveries_group ON crm_apple_deliveries (group_id);
CREATE INDEX crm_apple_deliveries_contact_work ON crm_apple_deliveries ((work->>'binding'),created_at,id) WHERE work IS NOT NULL AND status <> 'verified';
CREATE TABLE crm_apple_delivery_rules (
  category text PRIMARY KEY CHECK (category IN ('contacts','calendar','notes','reminders')),
  enabled boolean NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Refreshing the ETag of the same bound event is connector bookkeeping. Keep
-- the CRM editing version stable for a browser that already read this campaign.
-- Membership rows retain their existing 0004 timestamp trigger.
CREATE FUNCTION crm_campaign_business_updated_at() RETURNS trigger AS $$
BEGIN
  IF NEW.event_binding IS NOT NULL AND OLD.event_binding IS NOT NULL
     AND NEW.event_binding <> OLD.event_binding
     AND NEW.event_binding - ARRAY['etag','verified_at'] = OLD.event_binding - ARRAY['etag','verified_at']
     AND to_jsonb(NEW) - ARRAY['event_binding','updated_at'] = to_jsonb(OLD) - ARRAY['event_binding','updated_at'] THEN
    NEW.updated_at := OLD.updated_at;
  ELSE
    NEW.updated_at := GREATEST(date_trunc('milliseconds',clock_timestamp()),
      date_trunc('milliseconds',OLD.updated_at) + INTERVAL '1 millisecond',NEW.updated_at);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER trg_campaigns_updated_at ON campaigns;
CREATE TRIGGER trg_campaigns_updated_at BEFORE UPDATE ON campaigns
  FOR EACH ROW EXECUTE FUNCTION crm_campaign_business_updated_at();
