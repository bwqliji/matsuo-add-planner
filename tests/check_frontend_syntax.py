from pathlib import Path
import json
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"

html = (WEB / "index.html").read_text(encoding="utf-8")
scripts = re.findall(r"<script(?:\s[^>]*)?>(.*?)</script>", html, flags=re.DOTALL | re.IGNORECASE)
if not scripts:
    raise SystemExit("No inline JavaScript found in web/index.html")
source = "\n".join(scripts)
with tempfile.NamedTemporaryFile("w", suffix=".js", encoding="utf-8") as handle:
    handle.write(source)
    handle.flush()
    subprocess.run(["node", "--check", handle.name], check=True)
print("Frontend JavaScript syntax: OK")

proxy = ROOT / "functions" / "api" / "[[path]].js"
subprocess.run(
    ["node", "--input-type=module", "--check"],
    input=proxy.read_text(encoding="utf-8"),
    text=True,
    check=True,
)
print("Pages API bridge syntax: OK")

service_worker = WEB / "service-worker.js"
subprocess.run(
    ["node", "--check", str(service_worker)],
    check=True,
)
worker_source = service_worker.read_text(encoding="utf-8")
for required in ("addEventListener('push'", "addEventListener('notificationclick'", "url.pathname.includes('/api/')"):
    if required not in worker_source:
        raise SystemExit(f"Service worker is missing required behavior: {required}")
print("PWA service worker syntax and safety checks: OK")

manifest_path = WEB / "manifest.webmanifest"
manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
if manifest.get("display") != "standalone" or manifest.get("lang") != "ru":
    raise SystemExit("PWA manifest must use standalone display and Russian language")
for icon in manifest.get("icons", []):
    icon_path = WEB / icon["src"].removeprefix("./")
    if not icon_path.is_file():
        raise SystemExit(f"PWA icon does not exist: {icon_path.relative_to(ROOT)}")
print("PWA manifest and icon assets: OK")
