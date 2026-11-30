#!/usr/bin/env python3
"""
Convert Strix 1.7.0 run output (`strix_runs/<run>/run.json` + `vulnerabilities/*.md`)
into SARIF 2.1.0 for GitHub Code Scanning, enforcing the dual-gate check:
  1. run.json `.status == "completed"` (catches silent `--max-budget`/`--max-turns` stops!)
  2. Deterministic SHA-256 fingerprints for deduplication & `.security/strix-baseline.json`
"""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List

SEVERITY_TO_SARIF = {
    "critical": "error",
    "high": "error",
    "medium": "warning",
    "low": "note",
    "info": "note",
}


def compute_fingerprint(cwe: str, file_path: str, endpoint: str, sink: str) -> str:
    raw = f"{cwe.strip().upper()}|{file_path.strip()}|{endpoint.strip()}|{sink.strip()}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def parse_vuln_markdown(md_path: Path) -> Dict[str, Any]:
    text = md_path.read_text(encoding="utf-8", errors="replace")
    title = md_path.stem
    severity = "medium"
    cwe = "CWE-000"
    file_path = "repository"
    endpoint = ""
    sink = ""

    for line in text.splitlines():
        if line.startswith("# "):
            title = line[2:].strip()
        elif m := re.search(r"severity\s*:\s*([a-zA-Z]+)", line, re.I):
            severity = m.group(1).lower()
        elif m := re.search(r"(CWE-\d+)", line, re.I):
            cwe = m.group(1).upper()
        elif m := re.search(r"(?:file|location)\s*:\s*`?([^`\s]+)`?", line, re.I):
            file_path = m.group(1)
        elif m := re.search(r"endpoint\s*:\s*`?([^`\s]+)`?", line, re.I):
            endpoint = m.group(1)
        elif m := re.search(r"sink\s*:\s*`?([^`\n]+)`?", line, re.I):
            sink = m.group(1).strip()

    return {
        "id": md_path.stem,
        "title": title,
        "severity": severity,
        "cwe": cwe,
        "file_path": file_path,
        "endpoint": endpoint,
        "sink": sink or title,
        "description": text[:4000],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Convert Strix run output to SARIF 2.1.0")
    parser.add_argument("--run-dir", required=True, help="Path to strix_runs/<run-name>")
    parser.add_argument("--output", required=True, help="Output SARIF file path")
    parser.add_argument("--baseline", default=".security/strix-baseline.json", help="Optional baseline JSON path")
    parser.add_argument("--require-completed", action="store_true", help="Fail non-zero if run.json status != completed")
    args = parser.parse_args()

    run_dir = Path(args.run_dir)
    run_json_path = run_dir / "run.json"
    if not run_json_path.exists():
        print(f"FATAL: Missing {run_json_path}", file=sys.stderr)
        return 1

    run_meta = json.loads(run_json_path.read_text(encoding="utf-8"))
    status = str(run_meta.get("status", "unknown")).lower()
    print(f"[strix-to-sarif] Run status={status}")
    if args.require_completed and status != "completed":
        print(f"FATAL: Strix run status is '{status}', expected 'completed' (partial/budget-capped scan blocked).", file=sys.stderr)
        return 3

    baseline_fps = set()
    baseline_path = Path(args.baseline)
    if baseline_path.exists():
        try:
            data = json.loads(baseline_path.read_text(encoding="utf-8"))
            baseline_fps = set(data.get("suppressed_fingerprints", []))
        except Exception as exc:
            print(f"[strix-to-sarif] Warning: failed to read baseline: {exc}", file=sys.stderr)

    vulns: List[Dict[str, Any]] = []
    vulns_dir = run_dir / "vulnerabilities"
    if vulns_dir.exists():
        for md in sorted(vulns_dir.glob("*.md")):
            vulns.append(parse_vuln_markdown(md))

    # Also incorporate structured vulnerabilities array from run.json if present
    for item in run_meta.get("vulnerabilities", []) or []:
        if isinstance(item, dict) and not any(v["id"] == item.get("id") for v in vulns):
            vulns.append({
                "id": str(item.get("id", "strix-finding")),
                "title": str(item.get("title", "Security Finding")),
                "severity": str(item.get("severity", "medium")).lower(),
                "cwe": str(item.get("cwe", "CWE-000")),
                "file_path": str(item.get("file", "repository")),
                "endpoint": str(item.get("endpoint", "")),
                "sink": str(item.get("sink", item.get("title", ""))),
                "description": str(item.get("description", ""))[:4000],
            })

    rules: List[Dict[str, Any]] = []
    results: List[Dict[str, Any]] = []
    seen_rules = set()

    for v in vulns:
        fp = compute_fingerprint(v["cwe"], v["file_path"], v["endpoint"], v["sink"])
        if fp in baseline_fps:
            continue

        rule_id = f"STRIX-{v['cwe']}"
        if rule_id not in seen_rules:
            seen_rules.add(rule_id)
            rules.append({
                "id": rule_id,
                "name": v["title"][:120],
                "shortDescription": {"text": v["title"][:200]},
                "properties": {"tags": ["security", v["cwe"], f"severity:{v['severity']}"]},
            })

        results.append({
            "ruleId": rule_id,
            "level": SEVERITY_TO_SARIF.get(v["severity"], "warning"),
            "message": {"text": f"[{v['severity'].upper()}] {v['title']}\n\n{v['description']}"},
            "partialFingerprints": {"markovaFindingHash/v1": fp},
            "locations": [
                {
                    "physicalLocation": {
                        "artifactLocation": {"uri": v["file_path"].lstrip("/")},
                        "region": {"startLine": 1},
                    }
                }
            ],
        })

    sarif = {
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": [
            {
                "tool": {
                    "driver": {
                        "name": "Strix",
                        "version": str(run_meta.get("strix_version", "1.7.0")),
                        "rules": rules,
                    }
                },
                "results": results,
            }
        ],
    }

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(sarif, indent=2), encoding="utf-8")
    print(f"[strix-to-sarif] Wrote {len(results)} finding(s) to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
