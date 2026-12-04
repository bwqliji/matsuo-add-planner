-- MATSUO ADD PLANNER — migration 0008
-- Preserve the approved rotation order after reading schedule items from D1.

ALTER TABLE schedule_items ADD COLUMN slot_order INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_schedule_items_date_placement_order
  ON schedule_items(scheduled_date, placement, slot_order);
