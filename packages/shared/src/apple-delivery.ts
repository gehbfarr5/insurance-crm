export const appleDeliveryStatuses = ['queued', 'running', 'verified', 'blocked', 'needs_review'] as const;
export type AppleDeliveryStatus = typeof appleDeliveryStatuses[number];
export const appleDeliveryCategories = ['contacts', 'calendar', 'notes', 'reminders'] as const;
export type AppleDeliveryCategory = typeof appleDeliveryCategories[number];

export interface AppleDelivery {
  id: string;
  group_id: string;
  source: 'direct' | 'background';
  destination: string;
  operation: string;
  actor_id: string;
  actor_type: string;
  target: string;
  provider?: string;
  reconcile_kind?: 'intake' | 'contact_fields' | 'campaign_binding' | 'legacy_contact' | 'legacy_reminder';
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  observed?: Record<string, unknown>;
  status: AppleDeliveryStatus;
  created_at: string;
  updated_at: string;
  history: Array<{at: string; status: AppleDeliveryStatus; message: string; previous?: {
    destination:string; operation:string; target:string; before:Record<string,unknown>; after:Record<string,unknown>;
  }}>;
}
export interface AppleDeliveryList {items: AppleDelivery[]; next_cursor: string | null}
