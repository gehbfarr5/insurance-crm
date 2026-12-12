-- An old list has no reliable phone baseline. Never backfill it from today's profile.
ALTER TABLE crm_saved_screenings ADD COLUMN phone_marks text[];
