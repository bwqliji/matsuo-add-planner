from pathlib import Path
import re
import subprocess
import tempfile

html = (Path(__file__).resolve().parents[1] / "web" / "index.html").read_text(encoding="utf-8")
scripts = re.findall(r"<script(?:\s[^>]*)?>(.*?)</script>", html, flags=re.DOTALL | re.IGNORECASE)
if not scripts:
    raise SystemExit("No inline JavaScript found in web/index.html")
source = "\n".join(scripts)
with tempfile.NamedTemporaryFile("w", suffix=".js", encoding="utf-8") as handle:
    handle.write(source)
    handle.flush()
    subprocess.run(["node", "--check", handle.name], check=True)
print("Frontend JavaScript syntax: OK")

proxy = Path(__file__).resolve().parents[1] / "functions" / "api" / "[[path]].js"
subprocess.run(
    ["node", "--input-type=module", "--check"],
    input=proxy.read_text(encoding="utf-8"),
    text=True,
    check=True,
)
print("Pages API bridge syntax: OK")
