#!/usr/bin/env python3
"""
Prune privileged helper atomic installer (stdlib-only).
Used in dev/unpackaged builds via a single `pkexec /usr/bin/python3 -I -` invocation
with compile-time SHA-256 verification before atomic file replacement.
"""

import base64
import hashlib
import json
import os
import sys

ALLOWED_TARGETS = {
    "/usr/lib/prune/prune_helper_core.py": 0o644,
    "/usr/lib/prune/prune-helper-session": 0o755,
    "/usr/lib/prune/prune-helper-firmware": 0o755,
    "/usr/share/polkit-1/actions/dev.prune.linux.policy": 0o644,
}


def apply_manifest(
    manifest: list[dict],
    *,
    root_prefix: str = "",
    chown_root: bool = True,
) -> list[str]:
    if not isinstance(manifest, list) or len(manifest) != len(ALLOWED_TARGETS):
        raise ValueError("Installer manifest must specify all 4 allow-listed files")

    verified: list[tuple[str, int, bytes]] = []
    seen: set[str] = set()

    for entry in manifest:
        target = entry.get("targetPath")
        expected_sha = entry.get("sha256")
        payload_b64 = entry.get("contentBase64")
        if target not in ALLOWED_TARGETS or target in seen:
            raise ValueError(f"Disallowed or duplicate target path: {target!r}")
        if not isinstance(expected_sha, str) or len(expected_sha) != 64:
            raise ValueError(f"Invalid sha256 digest for {target}")
        if not isinstance(payload_b64, str):
            raise ValueError(f"Missing payload for {target}")

        raw = base64.b64decode(payload_b64.encode("ascii"), validate=True)
        actual_sha = hashlib.sha256(raw).hexdigest()
        if actual_sha != expected_sha.lower():
            raise ValueError(
                f"SHA-256 mismatch for {target}: expected {expected_sha}, got {actual_sha}"
            )
        seen.add(target)
        verified.append((target, ALLOWED_TARGETS[target], raw))

    updated: list[str] = []
    for target, mode, raw in verified:
        rel_target = target.lstrip("/") if root_prefix else target
        dest = os.path.join(root_prefix, rel_target) if root_prefix else target
        parent = os.path.dirname(dest)
        os.makedirs(parent, mode=0o755, exist_ok=True)
        if chown_root and parent.endswith("/prune"):
            os.chown(parent, 0, 0)
            os.chmod(parent, 0o755)

        tmp_path = f"{dest}.prune-tmp.{os.getpid()}"
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
        try:
            view = memoryview(raw)
            written = 0
            while written < len(view):
                written += os.write(fd, view[written:])
            if chown_root:
                os.fchown(fd, 0, 0)
            os.fchmod(fd, mode)
            os.fsync(fd)
        except Exception:
            os.close(fd)
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise
        os.close(fd)
        os.replace(tmp_path, dest)
        updated.append(target)

    return updated


def run_embedded_installer(manifest_json: str) -> int:
    try:
        manifest = json.loads(manifest_json)
        updated = apply_manifest(manifest)
        sys.stdout.write(json.dumps({"ok": True, "updatedFiles": updated}) + "\n")
        sys.stdout.flush()
        return 0
    except Exception as exc:
        sys.stderr.write(f"{exc}\n")
        sys.stderr.flush()
        return 1
