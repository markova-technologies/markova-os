#!/usr/bin/env python3
"""
Scrub sensitive credentials/headers from collected test artifacts (Section 5.6).
Fails build (exit 2) if any non-TEST_ONLY production secret pattern is detected.
"""

import argparse
import re
import sys
from pathlib import Path

REDACT_PATTERNS = [
    (re.compile(r"(Authorization\s*:\s*Bearer\s+)([A-Za-z0-9._\-]+)", re.I), r"\1[REDACTED]"),
    (re.compile(r"(Cookie\s*:\s*)([^\r\n]+)", re.I), r"\1[REDACTED]"),
    (re.compile(r"(x-service-auth\s*:\s*)([^\r\n]+)", re.I), r"\1[REDACTED]"),
    (re.compile(r"(x-gateway-sig\s*:\s*)([^\r\n]+)", re.I), r"\1[REDACTED]"),
]

LIVE_SECRET_DETECTORS = [
    re.compile(r"sk-(?!TEST_ONLY_)[A-Za-z0-9\-_]{20,}"),
    re.compile(r"gsk_(?!TEST_ONLY_)[A-Za-z0-9]{20,}"),
    re.compile(r"-----BEGIN (?:RSA )?PRIVATE KEY-----"),
]


def main() -> int:
    parser = argparse.ArgumentParser(description="Scrub test artifacts before archiving")
    parser.add_argument("directory", help="Artifact directory to scrub")
    args = parser.parse_args()

    target = Path(args.directory)
    if not target.exists():
        print(f"Directory does not exist: {target}", file=sys.stderr)
        return 1

    leaks = []
    files_scrubbed = 0
    for path in target.rglob("*"):
        if not path.is_file() or path.suffix.lower() in {".png", ".jpg", ".wav", ".pdf", ".gz", ".zip"}:
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        updated = text
        for regex, repl in REDACT_PATTERNS:
            updated = regex.sub(repl, updated)
        if updated != text:
            path.write_text(updated, encoding="utf-8")
            files_scrubbed += 1
        for detector in LIVE_SECRET_DETECTORS:
            if detector.search(updated):
                leaks.append(str(path))
                break

    print(f"[scrub-artifacts] Scrubbed {files_scrubbed} file(s) under {target}.")
    if leaks:
        print(f"FATAL: Non-TEST_ONLY secret pattern found in: {leaks}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
