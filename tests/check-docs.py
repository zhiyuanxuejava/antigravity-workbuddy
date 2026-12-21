#!/usr/bin/env python3
"""Repository documentation consistency and privacy hygiene checks."""
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
errors = []


def check(cond, msg):
    if not cond:
        errors.append(msg)


# 1. Version alignment between plugin/plugin.json and docs/CHANGELOG.md
pj = json.loads((ROOT / "plugin/plugin.json").read_text(encoding="utf-8"))
plugin_ver = pj.get("version", "")
changelog = (ROOT / "docs/CHANGELOG.md").read_text(encoding="utf-8")
m_cl = re.search(r"^## \[([^\]]+)\]", changelog, re.M)
changelog_ver = m_cl.group(1) if m_cl else ""
check(
    bool(plugin_ver) and plugin_ver == changelog_ver,
    f"Version mismatch: plugin.json={plugin_ver!r} vs CHANGELOG.md top={changelog_ver!r}",
)

# 2. Local relative links & images in README.md and docs/README.en.md
for md_rel in ("README.md", "docs/README.en.md"):
    md_path = ROOT / md_rel
    check(md_path.exists(), f"Missing documentation file: {md_rel}")
    if not md_path.exists():
        continue
    text = md_path.read_text(encoding="utf-8")
    clean = re.sub(r"```[\s\S]*?```", "", text)
    targets = re.findall(r'(?:href|src)="(\.\.?/[^"#?]+)"', clean)
    targets += re.findall(r"\]\((\.\.?/[^)#?]+)\)", clean)
    for t in targets:
        resolved = (md_path.parent / t).resolve()
        check(resolved.exists(), f"Broken relative link in {md_rel}: {t}")

# 3. Privacy & personal-path hygiene guard across tracked source files
forbidden_patterns = [
    (re.compile(r"C:\\appFiles\\|D:\\appFiles\\", re.I), "hardcoded personal appFiles path"),
    (re.compile(r"\b\d{6,}@qq\.com\b", re.I), "personal QQ email"),
    (re.compile(r"DESKTOP-[A-Z0-9]{6,}"), "local Windows machine hostname"),
    (re.compile(r"Co-Authored-By:", re.I), "AI co-author trailer"),
]
skip_dirs = {".git", "node_modules", "__pycache__"}
for p in ROOT.rglob("*"):
    if not p.is_file() or any(part in skip_dirs for part in p.parts):
        continue
    if p.resolve() == pathlib.Path(__file__).resolve():
        continue
    if p.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico"}:
        continue
    try:
        content = p.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        continue
    rel = p.relative_to(ROOT).as_posix()
    for pat, label in forbidden_patterns:
        if pat.search(content):
            check(False, f"Privacy check failed ({label}) in {rel}")

if errors:
    print("FAIL: Documentation & privacy checks failed:")
    for e in errors:
        print("  -", e)
    sys.exit(1)

print(f"PASS: Docs & privacy consistency checks passed (version={plugin_ver}).")
