import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../backend/src/worker.js", import.meta.url), "utf8");
const workerWithoutImports = worker.split("\n").filter(line => !line.startsWith('import { sendWebPush }')).join("\n");
const instrumented = workerWithoutImports.replace(
  "export default {",
  "export { ROTATION_TEMPLATE, rotationDayIndex };\nexport default {"
);
assert.notEqual(instrumented, workerWithoutImports, "Worker export hook must be found");
const moduleUrl = "data:text/javascript;base64," + Buffer.from(instrumented).toString("base64");
const { ROTATION_TEMPLATE, rotationDayIndex } = await import(moduleUrl);

assert.equal(ROTATION_TEMPLATE.length, 14);
assert.equal(rotationDayIndex("2026-12-01"), 0);
assert.equal(rotationDayIndex("2026-12-14"), 13);
assert.equal(rotationDayIndex("2026-12-15"), 0);
assert.equal(rotationDayIndex("2027-01-01"), 3);
assert.equal(rotationDayIndex("2026-11-30"), 13);

for (const day of ROTATION_TEMPLATE) {
  assert.equal(day.length, 4, "Each rotation day must contain four placements");
  assert.equal(day.filter(([placement]) => placement === "story").length, 2);
  assert.equal(day.filter(([placement]) => placement === "feed").length, 2);
  for (const [placement, projectId, materialType] of day) {
    assert.ok(["matsuo-agency", "matsuo-dispatch", "matsuo-chat", "matsuo-kf"].includes(projectId));
    assert.ok(
      placement === "story"
        ? ["banner", "video"].includes(materialType)
        : ["adbanner", "photo"].includes(materialType)
    );
  }
}
process.stdout.write("14-day rotation runtime checks passed\n");
