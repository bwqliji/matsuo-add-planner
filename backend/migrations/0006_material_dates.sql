-- MATSUO ADD PLANNER — migration 0006
-- Add an explicit work date to material records so the material library can
-- be queried independently of schedule_items.

ALTER TABLE materials ADD COLUMN scheduled_date TEXT;
CREATE INDEX IF NOT EXISTS idx_materials_scheduled_date
  ON materials(scheduled_date, project_id, placement, material_type);

UPDATE materials
SET scheduled_date = (
  SELECT s.scheduled_date
  FROM schedule_items s
  WHERE s.material_id = materials.id
  ORDER BY s.scheduled_date
  LIMIT 1
)
WHERE scheduled_date IS NULL;
