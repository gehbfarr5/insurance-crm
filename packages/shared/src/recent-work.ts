export interface SavedScreening {
  id: string;
  name: string;
  count: number;
  created_at: string;
}

export type WorkKind = 'call' | 'visit' | 'interaction' | 'followup' | 'campaign' | 'memo' | 'screening' | 'calendar' | 'contact' | 'reminder';
export interface WorkEntry {
  id: string;
  kind: WorkKind;
  occurred_at: string;
  title: string;
  customer_id?: string;
  campaign_id?: string;
  screening_id?: string;
  log_group_id?: string;
}

export interface RecentWork {
  today: string;
  days: { date: string; count: number }[];
  week: { calls: number; contacted: number; visits: number; completed: number; appointments: number; screenings: number; screened_customers: number };
  attention?: { blocked:number; needs_review:number };
  selected_day: string;
  entries: WorkEntry[];
}
