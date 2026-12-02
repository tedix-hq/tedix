#!/usr/bin/env python3
"""Assemble or restore a pilot tenant's portable data and signed history."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


PORTABLE = ("tedi.bundle", "blueprint.json")
HISTORY_MANIFEST = "history/manifest.json"
PINNED = (*PORTABLE, HISTORY_MANIFEST)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_json(path):
    return json.loads(path.read_bytes())


def copy_file(source, destination):
    if source.is_symlink() or not source.is_file():
        raise ValueError(f"Missing or non-regular file: {source.name}")
    shutil.copyfile(source, destination)


def copy_history(source, destination, expected, organization):
    if source.is_symlink() or not source.is_dir():
        raise ValueError("Missing or non-regular history directory")
    destination.mkdir()
    copy_file(source / "manifest.json", destination / "manifest.json")
    manifest_path = destination / "manifest.json"
    if digest(manifest_path) != expected:
        raise ValueError("History manifest SHA-256 mismatch")
    manifest = read_json(manifest_path)
    if manifest["organization"] != organization:
        raise ValueError("History tenant mismatch")
    for entry in manifest["files"]:
        name = entry["path"]
        if Path(name).name != name or name in ("", ".", "..", "manifest.json"):
            raise ValueError("Invalid history file name")
        copy_file(source / name, destination / name)


def verify_history(history, expected, args):
    verifier = Path(__file__).with_name("verify-history-pack.py")
    process = subprocess.run(
        [sys.executable, str(verifier), str(history), "--sha256", expected,
         "--keys", str(args.keys), "--ledger-verifier", str(args.ledger_verifier)],
        check=True, stdout=subprocess.PIPE, text=True,
    )
    report = json.loads(process.stdout)
    if not report.get("ledger", {}).get("keyFingerprints"):
        raise ValueError("Expected at least one signed history checkpoint")
    return report


def restore_tedi(bundle, repository, expected_id):
    ref = "refs/heads/portable-export"
    subprocess.run(
        ["git", "init", "--quiet", "--bare", "--template=", str(repository)], check=True
    )
    git = ["git", "-C", str(repository)]
    heads = subprocess.check_output(
        [*git, "bundle", "unbundle", str(bundle.resolve())], text=True
    )
    for head in heads.splitlines():
        object_id, name = head.split(" ", 1)
        if name == ref:
            subprocess.run([*git, "update-ref", ref, object_id], check=True)
            break
    else:
        raise ValueError("Missing portable tedi export branch")
    manifest = json.loads(subprocess.check_output(
        [*git, "show", f"{ref}:.tedix-portable/manifest.json"]
    ))
    if (manifest["format"], manifest["version"], manifest["sourceTediId"]) != (
        "tedix-tedi-git-bundle", 1, expected_id,
    ):
        raise ValueError("Unexpected portable tedi format or source ID")
    subprocess.run([*git, "symbolic-ref", "HEAD", ref], check=True)


def check_blueprint(path, organization):
    blueprint = read_json(path)
    if blueprint["envelopeVersion"] != 1 or blueprint["source"]["organizationId"] != organization:
        raise ValueError("Unexpected blueprint format or source tenant")


def assemble(args, staging):
    copy_file(args.tedi, staging / "tedi.bundle")
    copy_file(args.blueprint, staging / "blueprint.json")
    copy_history(args.history, staging / "history", args.history_sha256, args.organization)
    verify_history(staging / "history", args.history_sha256, args)
    check_blueprint(staging / "blueprint.json", args.organization)
    with tempfile.TemporaryDirectory() as scratch:
        restore_tedi(staging / "tedi.bundle", Path(scratch) / "tedi.git", args.tedi_id)
    manifest = {
        "format": "tedix-tenant-exit/v1",
        "organization": args.organization,
        "sourceTediId": args.tedi_id,
        "sha256": {name: digest(staging / name) for name in PINNED},
    }
    path = staging / "exit.json"
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return {"manifestSha256": digest(path), "organization": args.organization}


def restore(args, staging):
    pack = args.pack.resolve()
    if any(path.resolve().is_relative_to(pack) for path in (args.keys, args.ledger_verifier)):
        raise ValueError("Stage the public keys and verifier outside the exit bundle")
    copy_file(args.pack / "exit.json", staging / "exit.json")
    if digest(staging / "exit.json") != args.sha256:
        raise ValueError("Exit manifest SHA-256 mismatch")
    manifest = read_json(staging / "exit.json")
    if manifest["format"] != "tedix-tenant-exit/v1" or set(manifest["sha256"]) != set(PINNED):
        raise ValueError("Unexpected exit manifest format or inventory")
    if manifest["organization"] != args.organization:
        raise ValueError("Exit tenant mismatch")
    for name in PORTABLE:
        copy_file(args.pack / name, staging / name)
        if digest(staging / name) != manifest["sha256"][name]:
            raise ValueError(f"File SHA-256 mismatch: {name}")
    history_digest = manifest["sha256"][HISTORY_MANIFEST]
    copy_history(args.pack / "history", staging / "history", history_digest, args.organization)
    history = verify_history(staging / "history", history_digest, args)
    check_blueprint(staging / "blueprint.json", args.organization)
    restore_tedi(staging / "tedi.bundle", staging / "tedi.git", manifest["sourceTediId"])
    return {"manifestSha256": args.sha256, "history": history}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pack = commands.add_parser("assemble")
    pack.add_argument("--tedi-id", required=True, help="ID from the scoped source tedi export")
    pack.add_argument("--tedi", type=Path, required=True)
    pack.add_argument("--blueprint", type=Path, required=True)
    pack.add_argument("--history", type=Path, required=True)
    pack.add_argument("--history-sha256", required=True)
    recover = commands.add_parser("restore")
    recover.add_argument("pack", type=Path)
    recover.add_argument("--sha256", required=True, help="Exit manifest digest from the exporter")
    for command in (pack, recover):
        command.add_argument("--organization", required=True, help="Expected pilot tenant ID")
        command.add_argument("--keys", type=Path, required=True,
                             help="Independently obtained ledger public key map")
        command.add_argument("--ledger-verifier", type=Path, required=True,
                             help="Ledger verifier staged independently of the bundle")
        command.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        args.output.mkdir(mode=0o700)
        try:
            with tempfile.TemporaryDirectory(dir=args.output.parent) as scratch:
                staging = Path(scratch)
                report = (assemble if args.command == "assemble" else restore)(args, staging)
                os.replace(staging, args.output)
        except BaseException:
            args.output.rmdir()
            raise
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
