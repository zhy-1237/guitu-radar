#!/usr/bin/env python3
"""Offline, non-invasive source/dependency triage for the Guitu project.

This is a lightweight inventory, not a replacement for a full SAST/SCA product.
It never prints credential values. Use --out to retain a JSON evidence snapshot.
"""
from __future__ import annotations

import argparse
import ast
import importlib.util
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXCLUDED_DIRS = {".git", "__pycache__", ".venv", "venv", "node_modules", "vendor", "_backup_20261206_guide", "audit", "certs", "data"}
SOURCE_SUFFIXES = {".py", ".js", ".html", ".css", ".json", ".toml", ".ini", ".cfg", ".txt", ".yml", ".yaml"}
CREDENTIAL_PATTERN = re.compile(
    r"(?i)(?:api[_-]?key|[a-z0-9_-]*[_-]key|access[_-]?token|client[_-]?secret|security[_-]?code|jscode|password|passwd|secret)"
    r"\s*[\"']?\s*[:=]\s*[\"']([A-Za-z0-9_./+=-]{20,})[\"']"
)
PLACEHOLDERS = ("your_", "replace", "example", "placeholder", "changeme", "fake")
RISK_CALLS = {
    "eval": "dynamic-code-evaluation",
    "exec": "dynamic-code-execution",
    "pickle.load": "unsafe-deserialization",
    "pickle.loads": "unsafe-deserialization",
    "os.system": "shell-command",
    "subprocess.Popen": "subprocess-use-review",
    "subprocess.run": "subprocess-use-review",
    "ssl._create_unverified_context": "tls-verification-disabled",
}


def files_to_scan() -> list[Path]:
    result = []
    for path in ROOT.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in SOURCE_SUFFIXES:
            continue
        relative = path.relative_to(ROOT)
        if any(part in EXCLUDED_DIRS for part in relative.parts):
            continue
        # Scan source and example config; exclude local secret config and resident data.
        # Private credentials are deliberately outside this source scan.
        if relative.as_posix() == "config.json":
            continue
        result.append(path)
    return sorted(result)


def module_name(path: Path) -> str:
    return path.relative_to(ROOT).with_suffix("").as_posix().replace("/", ".")


def scan() -> dict:
    scanned = files_to_scan()
    first_party = {name for p in scanned if p.suffix == ".py" for name in (module_name(p).split(".")[0], p.stem)}
    third_party: set[str] = set()
    findings: list[dict] = []
    secrets: list[dict] = []
    python_files = 0
    for path in scanned:
        rel = path.relative_to(ROOT).as_posix()
        try:
            text = path.read_text(encoding="utf-8-sig")
        except (UnicodeError, OSError):
            continue
        for match in CREDENTIAL_PATTERN.finditer(text):
            value = match.group(1)
            lowered = value.lower()
            if lowered.startswith(PLACEHOLDERS):
                continue
            secrets.append({"file": rel, "category": "possible-hardcoded-credential", "line": text.count("\n", 0, match.start()) + 1})
        if path.suffix != ".py":
            continue
        python_files += 1
        try:
            tree = ast.parse(text, filename=rel)
        except SyntaxError as exc:
            findings.append({"file": rel, "category": "python-syntax-error", "line": exc.lineno})
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module:
                names = [node.module.split(".")[0]]
            else:
                names = []
            for name in names:
                if name not in sys.stdlib_module_names and name not in first_party:
                    third_party.add(name)
            if isinstance(node, ast.Call):
                parts = []
                cur = node.func
                while isinstance(cur, ast.Attribute):
                    parts.append(cur.attr)
                    cur = cur.value
                if isinstance(cur, ast.Name):
                    parts.append(cur.id)
                call = ".".join(reversed(parts))
                category = RISK_CALLS.get(call)
                if call in ("subprocess.run", "subprocess.Popen") and any(k.arg == "shell" and isinstance(k.value, ast.Constant) and k.value.value is True for k in node.keywords):
                    category = "subprocess-shell-true"
                if category:
                    findings.append({"file": rel, "category": category, "line": node.lineno})

    manifests = [p.relative_to(ROOT).as_posix() for p in ROOT.rglob("*") if p.is_file()
                 and p.name.lower() in {"requirements.txt", "pyproject.toml", "poetry.lock", "pipfile", "pipfile.lock", "package.json", "package-lock.json"}
                 and not any(part in EXCLUDED_DIRS for part in p.relative_to(ROOT).parts)]
    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "scope": "first-party source and example config; private config.json, data/, certs/, vendor, backups and bytecode excluded",
        "disclaimer": "Lightweight offline triage; not a full SAST/SCA or penetration test.",
        "filesScanned": len(scanned),
        "pythonFilesParsed": python_files,
        "dependencyManifests": manifests,
        "thirdPartyPythonImports": sorted(third_party),
        "pipAuditAvailable": importlib.util.find_spec("pip_audit") is not None,
        "possibleCredentialFindings": secrets,
        "codeReviewIndicators": findings,
        "summary": {
            "possibleCredentials": len(secrets),
            "thirdPartyImports": len(third_party),
            "codeReviewIndicators": len(findings),
            "syntaxErrors": sum(x["category"] == "python-syntax-error" for x in findings),
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, help="write JSON report here (does not overwrite unless requested)")
    parser.add_argument("--force", action="store_true", help="allow replacing an existing --out file")
    args = parser.parse_args()
    report = scan()
    encoded = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        target = args.out if args.out.is_absolute() else ROOT / args.out
        if target.exists() and not args.force:
            parser.error(f"refusing to overwrite existing report: {target}; pass --force")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(encoded, encoding="utf-8", newline="\n")
        print(f"Wrote {target.relative_to(ROOT) if target.is_relative_to(ROOT) else target}")
    print(json.dumps(report["summary"], ensure_ascii=False, sort_keys=True))
    return 1 if report["summary"]["possibleCredentials"] or report["summary"]["syntaxErrors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
