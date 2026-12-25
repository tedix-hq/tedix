#!/usr/bin/env python3
"""Offline integrity check. Obtain the manifest digest through a trusted channel."""
import argparse
import datetime
import hashlib
import json
import subprocess
from pathlib import Path


def timestamp(value, epoch=False):
    if epoch:
        parsed = datetime.datetime.fromtimestamp(value, datetime.timezone.utc)
    else:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.timezone.utc)
    # The manifest records milliseconds; rows can carry microseconds.
    return parsed.replace(microsecond=parsed.microsecond // 1000 * 1000)


def verify(root, expected, keys=None, ledger_verifier=None):
    raw = (root / "manifest.json").read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError("Manifest SHA-256 mismatch")
    manifest = json.loads(raw)
    if manifest["format"] != "tedix-history-pack/v1":
        raise ValueError("Unknown pack format")
    tables = {entry["table"]: entry for entry in manifest["tables"]}
    lower, upper = timestamp(manifest["from"]), timestamp(manifest["to"])
    seen = set()
    counts = {}
    for entry in manifest["files"]:
        name = entry["path"]
        if name in seen or Path(name).name != name or name in (".", "..", "manifest.json"):
            raise ValueError("Invalid or duplicate file path")
        seen.add(name)
        path = root / name
        if path.is_symlink():
            raise ValueError("Pack files cannot be symlinks")
        digest = hashlib.sha256()
        rows, times = 0, []
        with path.open("rb") as stream:
            for line in stream:
                digest.update(line)
                if entry["table"] is None:
                    continue
                row = json.loads(line)
                spec = tables[entry["table"]]
                if not spec.get("indirect") and row[spec["owner"]] != manifest["organization"]:
                    raise ValueError("Tenant mismatch")
                if spec["time"]:
                    time = timestamp(row[spec["time"]], spec.get("epoch", False))
                    if not lower <= time < upper:
                        raise ValueError("Row outside requested range")
                    times.append(time)
                rows += 1
        if digest.hexdigest() != entry["sha256"] or path.stat().st_size != entry["bytes"]:
            raise ValueError("File SHA-256 or size mismatch: " + name)
        if entry["table"] is not None:
            if rows != entry["rows"]:
                raise ValueError("Row count mismatch: " + name)
            if times:
                if min(times) != timestamp(entry["from"]) or max(times) != timestamp(entry["to"]):
                    raise ValueError("Observed time range mismatch: " + name)
            elif entry["from"] is not None or entry["to"] is not None:
                raise ValueError("Unexpected time range: " + name)
            source = next((prefix for prefix in ("d1-archive/v1", "audit-exports/v1") if entry["source"].startswith(prefix + "/")), entry["source"])
            key = (entry["table"], source)
            counts[key] = counts.get(key, 0) + rows
    for scan in manifest["scans"]:
        if counts.pop((scan["table"], scan["source"]), 0) != scan["rows"]:
            raise ValueError("Scan count mismatch")
    if counts:
        raise ValueError("File has no matching scan")
    result = {"verifiedFiles": len(seen), "organization": manifest["organization"], "manifestSha256": expected}
    if "ledger" in manifest:
        if keys is None:
            raise ValueError("Supply --keys with independently obtained ledger public keys ({} for unsigned history)")
        if ledger_verifier is None:
            if "verify-ledger.js" not in seen:
                raise ValueError("Missing ledger verifier")
            ledger_verifier = root / "verify-ledger.js"
        checked = subprocess.run(["bun", str(ledger_verifier), str(root), str(keys)], capture_output=True, text=True)
        if checked.returncode:
            raise ValueError(f"Ledger verifier failed: {checked.stderr.strip()}")
        result["ledger"] = json.loads(checked.stdout)
        if any(result["ledger"][key] != value for key, value in manifest["ledger"].items() if key != "keyProvenance"):
            raise ValueError("Ledger summary mismatch")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pack", type=Path)
    parser.add_argument("--sha256", required=True, help="Trusted manifest SHA-256 from the export receipt")
    parser.add_argument("--keys", type=Path, help="Independent key-id to base64 Ed25519 SPKI map")
    parser.add_argument("--ledger-verifier", type=Path, help="Use a trusted local verifier in place of the bundled script")
    args = parser.parse_args()
    print(json.dumps(verify(
        args.pack.resolve(), args.sha256,
        args.keys.resolve() if args.keys else None,
        args.ledger_verifier.resolve() if args.ledger_verifier else None,
    )))
