#!/usr/bin/env python3
"""Prune privileged helper core (stdlib-only NDJSON protocol)."""

from __future__ import annotations

import collections
import ctypes
import fcntl
import hashlib
import json
import os
import re
import selectors
import shutil
import signal
import stat
import struct
import subprocess
import sys
import threading
import time
from typing import Any

MAX_FRAME_BYTES = 65_536
MIN_SNAPSHOT_BYTES = 5 * 1024 * 1024 * 1024  # 5 GB
MIN_BTRFS_META_BYTES = 256 * 1024 * 1024  # 256 MB
COREDUMP_DIR = "/var/lib/systemd/coredump"

SCRUBBED_ENV = {
    "PATH": "/usr/sbin:/usr/bin:/sbin:/bin",
    "LC_ALL": "C.UTF-8",
    "LANG": "C.UTF-8",
    "DEBIAN_FRONTEND": "noninteractive",
}

_TEST_SANDBOX_PREFIX = "/tmp/prune-sandbox-"
_TEST_SANDBOX_SENTINEL = ".prune-test-sandbox"
_TEST_SANDBOX_MARKER = "PRUNE_TEST_SANDBOX_V1"


def _resolve_test_sandbox() -> str | None:
    """Resolve verified non-root test sandbox from PRUNE_HELPER_TEST_SANDBOX.

    Strictly ignored whenever running as root (os.geteuid() == 0).
    """
    if os.geteuid() == 0:
        return None
    raw = os.environ.get("PRUNE_HELPER_TEST_SANDBOX")
    if not raw or os.path.islink(raw):
        return None
    resolved = os.path.realpath(raw)
    if not resolved.startswith(_TEST_SANDBOX_PREFIX) or not os.path.isdir(resolved):
        return None
    sentinel = os.path.join(resolved, _TEST_SANDBOX_SENTINEL)
    if os.path.islink(sentinel) or not os.path.isfile(sentinel):
        return None
    try:
        with open(sentinel, "r", encoding="utf-8") as fh:
            lines = {line.strip() for line in fh}
    except OSError:
        return None
    return resolved if _TEST_SANDBOX_MARKER in lines else None


def _sandbox_path(host_path: str) -> str:
    sandbox = _resolve_test_sandbox()
    if sandbox is None:
        return host_path
    return os.path.join(sandbox, host_path.lstrip("/"))


def _coredump_dir() -> str:
    if COREDUMP_DIR != "/var/lib/systemd/coredump":
        return COREDUMP_DIR
    return _sandbox_path(COREDUMP_DIR)


def _get_scrubbed_env() -> dict[str, str]:
    env = dict(SCRUBBED_ENV)
    sandbox = _resolve_test_sandbox()
    if sandbox is not None:
        env["PATH"] = f"{os.path.join(sandbox, 'bin')}:{SCRUBBED_ENV['PATH']}"
    return env


def _which(cmd: str) -> str | None:
    return shutil.which(cmd, path=_get_scrubbed_env()["PATH"])

SESSION_ACTIONS = frozenset(
    {
        "ping",
        "shutdown",
        "cancel",
        "journal_vacuum",
        "pkg_clean_cache",
        "pkg_remove_orphans",
        "pkg_upgrade",
        "flatpak_unused_system",
        "coredump_clean",
        "snapshot_create_pre",
        "snapshot_create_post",
        "btrfs_subvolume_list",
    }
)

FIRMWARE_ACTIONS = frozenset(
    {
        "ping",
        "shutdown",
        "cancel",
        "fwupd_refresh",
        "fwupd_update",
    }
)

# Host OS-tree mutations blocked on immutable distros (Silverblue/Kinoite/NixOS).
# Note: /var (journal/coredump), system Flatpak, and fwupd operations remain permitted.
HOST_OS_MUTATING_ACTIONS = frozenset(
    {
        "pkg_clean_cache",
        "pkg_remove_orphans",
        "snapshot_create_pre",
        "snapshot_create_post",
    }
)

ALLOWED_REQ_KEYS = frozenset({"id", "action", "params", "target_id"})

RETENTION_RE = re.compile(r"^[1-9][0-9]*(h|d|M|G)$")
PKG_NAME_RE = re.compile(r"^[a-zA-Z0-9.+_:@-]+$")
FLATPAK_REF_RE = re.compile(r"^[a-zA-Z0-9.+_:@/-]+$")
DEVICE_ID_RE = re.compile(r"^[a-zA-Z0-9._:-]{4,128}$")
VERSION_RE = re.compile(r"^[a-zA-Z0-9.+_~:-]{1,64}$")
JOB_ID_RE = re.compile(r"^job_[a-zA-Z0-9_-]{4,80}$")
SAFE_DESC_RE = re.compile(r"^[a-zA-Z0-9 ._\[\]-]{1,80}$")
SNAPPER_CONFIG_RE = re.compile(r"^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,31}$")
DIGEST_RE = re.compile(r"^[a-fA-F0-9]{8,128}$")

_emit_lock = threading.Lock()


class HelperValidationError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def emit(frame: dict[str, Any]) -> None:
    """Serialize one NDJSON frame guaranteed <= MAX_FRAME_BYTES under a lock."""
    payload = json.dumps(frame, separators=(",", ":")).encode("utf-8")
    if len(payload) + 1 > MAX_FRAME_BYTES:
        trimmed = dict(frame)
        suffix = "... [truncated]"
        for field in ("line", "message"):
            val = trimmed.get(field)
            if isinstance(val, str):
                budget = max(
                    64,
                    MAX_FRAME_BYTES - len(payload) + len(val.encode("utf-8")) - 256,
                )
                encoded = val.encode("utf-8")[:budget].decode(
                    "utf-8", errors="ignore"
                )
                trimmed[field] = encoded + suffix
                payload = json.dumps(trimmed, separators=(",", ":")).encode("utf-8")
                if len(payload) + 1 <= MAX_FRAME_BYTES:
                    break
        if len(payload) + 1 > MAX_FRAME_BYTES:
            trimmed = {
                "type": "error",
                "id": str(frame.get("id", "unknown"))[:128],
                "code": "CommandFailed",
                "message": "Helper response frame exceeded 65536 byte cap",
            }
            payload = json.dumps(trimmed, separators=(",", ":")).encode("utf-8")

    with _emit_lock:
        sys.stdout.buffer.write(payload + b"\n")
        sys.stdout.buffer.flush()


def install_pdeathsig() -> None:
    """Ask Linux kernel to send SIGTERM if parent process exits."""
    try:
        libc = ctypes.CDLL("libc.so.6")
        pr_set_pdeathsig = 1
        libc.prctl(pr_set_pdeathsig, signal.SIGTERM)
    except Exception:
        pass


def is_immutable_os() -> bool:
    """Detect booted immutable OS markers without false-positiving on mutable dnf+rpm-ostree hosts."""
    sandbox = _resolve_test_sandbox()
    if sandbox is not None:
        return (
            os.path.exists(os.path.join(sandbox, "run/ostree-booted"))
            or os.path.exists(os.path.join(sandbox, "etc/NIXOS"))
            or os.path.exists(os.path.join(sandbox, "immutable_marker"))
        )
    if os.path.exists("/run/ostree-booted") or os.path.exists("/etc/NIXOS"):
        return True
    try:
        st_vfs = os.statvfs("/usr")
        st_rdonly = getattr(os, "ST_RDONLY", 1)
        return bool(st_vfs.f_flag & st_rdonly)
    except OSError:
        return False


def _is_action_blocked_by_immutable_os(action: str, params: dict[str, Any]) -> bool:
    if not is_immutable_os():
        return False
    if action in HOST_OS_MUTATING_ACTIONS:
        return True
    if action == "pkg_upgrade":
        return params.get("manager") != "flatpak"
    return False


_UNSET: Any = object()


class _ActiveChildState:
    def __init__(self, stop_event: threading.Event | None = None) -> None:
        self.lock = threading.RLock()
        self.stop_event = stop_event
        self.req_id: str | None = None
        self.proc: subprocess.Popen[str] | None = None
        self.commit_guarded: bool = False
        self.cancelled: bool = False
        self.cancelled_ids: set[str] = set()

    def begin_request(
        self, req_id: str, stop_event: threading.Event | None = None
    ) -> threading.Event | None:
        with self.lock:
            prev_stop_event = self.stop_event
            if stop_event is not None:
                self.stop_event = stop_event
            self.req_id = req_id
            self.proc = None
            self.commit_guarded = False
            self.cancelled = req_id in self.cancelled_ids
            return prev_stop_event

    def finish_request(
        self, req_id: str, stop_event: Any = _UNSET
    ) -> None:
        with self.lock:
            if self.req_id == req_id:
                self.proc = None
                self.req_id = None
                self.commit_guarded = False
                self.cancelled = False
            self.cancelled_ids.discard(req_id)
            if stop_event is not _UNSET:
                self.stop_event = stop_event

    def is_aborted(
        self,
        req_id: str | None = None,
        stop_event: threading.Event | None = None,
        *,
        check_stop_event: bool = True,
    ) -> bool:
        with self.lock:
            effective_stop = stop_event if stop_event is not None else self.stop_event
            cancelled_for_req = (
                (req_id is not None and req_id in self.cancelled_ids)
                or (
                    self.cancelled
                    and (req_id is None or self.req_id == req_id)
                )
            )
            return cancelled_for_req or (
                check_stop_event
                and effective_stop is not None
                and effective_stop.is_set()
            )

    def _is_aborted_locked(
        self,
        check_stop_event: bool = True,
        stop_event: threading.Event | None = None,
    ) -> bool:
        effective_stop = stop_event if stop_event is not None else self.stop_event
        return self.cancelled or (
            check_stop_event
            and effective_stop is not None
            and effective_stop.is_set()
        )

    def _begin_cancel_locked(
        self, target_id: str | None = None
    ) -> tuple[bool, bool, subprocess.Popen[str] | None]:
        """Mark active non-guarded operation cancelled while lock is held.

        Returns (cancelled_now, deferred_due_to_commit_guard, proc_to_terminate).
        Never adds unknown target_id values to cancelled_ids.
        """
        if not self.req_id or (target_id is not None and self.req_id != target_id):
            return False, False, None
        if self.commit_guarded:
            return False, True, None
        self.cancelled = True
        self.cancelled_ids.add(self.req_id)
        return True, False, self.proc

    def request_cancel(self, target_id: str | None = None) -> tuple[bool, bool]:
        """
        Mark active non-guarded operation cancelled even if still in 'preparing' before proc spawns.
        Returns (cancelled_now, deferred_due_to_commit_guard).
        """
        with self.lock:
            cancelled_now, deferred, proc = self._begin_cancel_locked(target_id)
        if proc and proc.poll() is None:
            self._terminate_proc_group(proc)
        return cancelled_now, deferred

    def kill_group(self, grace_sec: float = 1.5) -> bool:
        with self.lock:
            if self.commit_guarded:
                return False
            proc = self.proc
            if not proc or proc.poll() is not None:
                if self.req_id:
                    self.cancelled = True
                    self.cancelled_ids.add(self.req_id)
                    return True
                return False
            self.cancelled = True
            if self.req_id:
                self.cancelled_ids.add(self.req_id)
        self._terminate_proc_group(proc, grace_sec)
        return True

    @staticmethod
    def _terminate_proc_group(
        proc: subprocess.Popen[str], grace_sec: float = 1.5
    ) -> None:
        if proc.poll() is not None:
            return
        pgid = proc.pid
        try:
            os.killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            return
        deadline = time.monotonic() + grace_sec
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                return
            time.sleep(0.05)
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def _cleanup_aborted_proc(proc: subprocess.Popen[str]) -> None:
    _ActiveChildState._terminate_proc_group(proc)
    if proc.stdout:
        try:
            proc.stdout.close()
        except OSError:
            pass
    if proc.stderr:
        try:
            proc.stderr.close()
        except OSError:
            pass
    try:
        proc.wait()
    except OSError:
        pass


def _spawn_tracked_popen(
    argv: list[str],
    active_state: _ActiveChildState | None,
    *,
    check_stop_event: bool = True,
    cancel_message: str = "Operation cancelled during preparing phase",
    stop_event: threading.Event | None = None,
) -> subprocess.Popen[str]:
    if active_state is not None:
        with active_state.lock:
            if active_state._is_aborted_locked(
                check_stop_event=check_stop_event, stop_event=stop_event
            ):
                active_state.cancelled = True
                raise HelperValidationError("Cancelled", cancel_message)
    elif check_stop_event and stop_event is not None and stop_event.is_set():
        raise HelperValidationError("Cancelled", cancel_message)

    try:
        proc = subprocess.Popen(
            argv,
            shell=False,
            start_new_session=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=_get_scrubbed_env(),
        )
    except OSError as exc:
        cmd = argv[0] if argv else ""
        raise HelperValidationError(
            "CommandFailed", f"Failed to spawn '{cmd}': {exc}"
        ) from exc

    if active_state is not None:
        aborted = False
        with active_state.lock:
            active_state.proc = proc
            if active_state._is_aborted_locked(
                check_stop_event=check_stop_event, stop_event=stop_event
            ):
                active_state.cancelled = True
                active_state.proc = None
                aborted = True
        if aborted:
            _cleanup_aborted_proc(proc)
            raise HelperValidationError("Cancelled", cancel_message)
    elif check_stop_event and stop_event is not None and stop_event.is_set():
        _cleanup_aborted_proc(proc)
        raise HelperValidationError("Cancelled", cancel_message)

    return proc


def _run_interruptible_probe(
    argv: list[str],
    active_state: _ActiveChildState | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run a read-only probe process registered on active_state so cancel/SIGTERM aborts it immediately."""
    proc = _spawn_tracked_popen(
        argv,
        active_state,
        check_stop_event=True,
        cancel_message="Operation cancelled during preparing phase",
    )
    try:
        stdout, stderr = proc.communicate()
        exit_code = proc.returncode
    finally:
        if active_state:
            with active_state.lock:
                if active_state.proc is proc:
                    active_state.proc = None

    if active_state:
        with active_state.lock:
            if active_state._is_aborted_locked(check_stop_event=True):
                raise HelperValidationError(
                    "Cancelled", "Operation cancelled during preparing phase"
                )

    return subprocess.CompletedProcess(argv, exit_code, stdout, stderr)


def _probe_power_supply() -> tuple[bool, int | None]:
    """
    Returns (ac_online, lowest_discharging_battery_pct).
    Desktops without any battery return (True, None).
    """
    base = _sandbox_path("/sys/class/power_supply")
    if not os.path.isdir(base):
        return True, None
    has_battery = False
    ac_online = False
    discharging_pcts: list[int] = []
    any_charging = False
    try:
        entries = sorted(os.listdir(base))
    except OSError:
        return True, None

    for name in entries:
        supply_dir = os.path.join(base, name)
        try:
            with open(os.path.join(supply_dir, "type"), "r", encoding="utf-8") as f:
                stype = f.read().strip()
        except OSError:
            continue

        if stype == "Mains" or stype.startswith("USB"):
            try:
                with open(os.path.join(supply_dir, "online"), "r", encoding="utf-8") as f:
                    if f.read().strip() == "1":
                        ac_online = True
            except OSError:
                pass
        elif stype == "Battery":
            has_battery = True
            status = ""
            cap: int | None = None
            try:
                with open(os.path.join(supply_dir, "status"), "r", encoding="utf-8") as f:
                    status = f.read().strip()
            except OSError:
                pass
            try:
                with open(os.path.join(supply_dir, "capacity"), "r", encoding="utf-8") as f:
                    cap = int(f.read().strip())
            except (OSError, ValueError):
                pass
            if status in {"Charging", "Full", "Not charging"}:
                any_charging = True
            elif status == "Discharging" and cap is not None:
                discharging_pcts.append(cap)

    if not has_battery:
        return True, None
    effective_ac = ac_online or (any_charging and not discharging_pcts)
    lowest_pct = min(discharging_pcts) if discharging_pcts else None
    return effective_ac, lowest_pct


def _is_posix_lock_held(path: str) -> bool:
    """Safely check if an active POSIX write lock is held via F_GETLK without creating/modifying the file."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return False
    except OSError:
        return False

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return False
        flock_in = struct.pack("@hhqqi", fcntl.F_WRLCK, os.SEEK_SET, 0, 0, 0)
        flock_out = fcntl.fcntl(fd, fcntl.F_GETLK, flock_in)
        l_type, _whence, _start, _len, _pid = struct.unpack("@hhqqi", flock_out)
        return l_type != fcntl.F_UNLCK
    except OSError:
        return False
    finally:
        os.close(fd)


def _check_fwupd_dbus_busy(active_state: _ActiveChildState | None = None) -> bool:
    if os.path.exists(_sandbox_path("/run/fwupd.lock")):
        return True
    if not _which("busctl"):
        return False
    res = _run_interruptible_probe(
        [
            "busctl",
            "get-property",
            "org.freedesktop.fwupd",
            "/",
            "org.freedesktop.fwupd",
            "Status",
        ],
        active_state,
    )
    if res.returncode == 0:
        # Status 0 = Unknown, 1 = Idle
        parts = res.stdout.strip().split()
        if len(parts) >= 2 and parts[-1].isdigit():
            return int(parts[-1]) > 1
    return False


def _check_package_lock(
    action: str,
    params: dict[str, Any],
    active_state: _ActiveChildState | None = None,
) -> None:
    if action == "fwupd_update":
        if _check_fwupd_dbus_busy(active_state):
            raise HelperValidationError(
                "LockBusy", "fwupd daemon is currently busy with another operation"
            )
        return

    manager = params.get("manager")
    if manager == "apt":
        for lock_path in ("/var/lib/dpkg/lock-frontend", "/var/lib/dpkg/lock"):
            if _is_posix_lock_held(_sandbox_path(lock_path)):
                raise HelperValidationError(
                    "LockBusy", f"APT/dpkg lock is held ({lock_path})"
                )
    elif manager == "pacman":
        db_lck = _sandbox_path("/var/lib/pacman/db.lck")
        try:
            st = os.lstat(db_lck)
            if stat.S_ISLNK(st.st_mode) or stat.S_ISREG(st.st_mode):
                raise HelperValidationError(
                    "LockBusy", f"Pacman database lock exists ({db_lck})"
                )
        except FileNotFoundError:
            pass
    elif manager == "dnf":
        for lock_path in ("/run/dnf/rpm.pid", "/var/cache/dnf/metadata_lock.pid"):
            if os.path.exists(_sandbox_path(lock_path)):
                raise HelperValidationError(
                    "LockBusy", f"DNF transaction lock is active ({lock_path})"
                )
        if _is_posix_lock_held(_sandbox_path("/var/lib/rpm/.rpm.lock")):
            raise HelperValidationError(
                "LockBusy", "RPM database lock is held (/var/lib/rpm/.rpm.lock)"
            )


def _check_power_gates(action: str, params: dict[str, Any]) -> None:
    ac_online, battery_pct = _probe_power_supply()
    if action == "fwupd_update" and not ac_online:
        raise HelperValidationError(
            "AcRequired",
            "Firmware updates require AC power connected",
        )
    if (
        action == "pkg_upgrade"
        and not params.get("allow_battery", False)
        and not ac_online
        and battery_pct is not None
        and battery_pct < 30
    ):
        raise HelperValidationError(
            "BatteryLow",
            f"Battery level ({battery_pct}%) is below 30% and AC is disconnected",
        )


def _resolve_snapper_subvolume(config: str) -> str:
    cfg_path = _sandbox_path(f"/etc/snapper/configs/{config}")
    try:
        fd = os.open(cfg_path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            for line in f:
                stripped = line.strip()
                if stripped.startswith("SUBVOLUME="):
                    val = stripped.split("=", 1)[1].strip().strip('"').strip("'")
                    if val and os.path.isdir(val):
                        return val
    except OSError:
        pass
    return "/"


def _resolve_timeshift_target() -> str:
    cfg_path = _sandbox_path("/etc/timeshift/timeshift.json")
    if not os.path.isfile(cfg_path):
        return "/"
    try:
        with open(cfg_path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        if cfg.get("btrfs_mode", "false") == "true":
            return "/"
        dev_uuid = cfg.get("backup_device_uuid")
        if isinstance(dev_uuid, str) and dev_uuid:
            candidate = _sandbox_path("/run/timeshift/backup")
            if os.path.isdir(candidate):
                return candidate
    except Exception:
        pass
    return "/"


def _get_available_bytes(target_path: str) -> int:
    st_vfs = os.statvfs(target_path)
    return int(st_vfs.f_bavail) * int(st_vfs.f_frsize)


def _get_btrfs_space_bytes(
    target_path: str, active_state: _ActiveChildState | None = None
) -> tuple[int, int] | None:
    """Return (free_estimated_bytes, metadata_available_bytes) if Btrfs CLI succeeds, else None."""
    if not _which("btrfs"):
        return None
    res = _run_interruptible_probe(
        ["btrfs", "filesystem", "usage", "-b", target_path], active_state
    )
    if res.returncode != 0:
        return None
    free_est: int | None = None
    unallocated: int | None = None
    meta_avail: int | None = None
    for raw in res.stdout.splitlines():
        line = raw.strip()
        if line.startswith("Free (estimated):"):
            m = re.search(r":\s*([0-9]+)", line)
            if m:
                free_est = int(m.group(1))
        elif line.startswith("Device unallocated:"):
            m = re.search(r":\s*([0-9]+)", line)
            if m:
                unallocated = int(m.group(1))
        elif line.startswith("Metadata,"):
            m_size = re.search(r"Size:([0-9]+)", line)
            m_used = re.search(r"Used:([0-9]+)", line)
            if m_size and m_used:
                meta_avail = max(0, int(m_size.group(1)) - int(m_used.group(1)))
    if free_est is not None and meta_avail is not None:
        return free_est, meta_avail + (unallocated or 0)
    return None


def _check_snapshot_space(
    action: str,
    params: dict[str, Any],
    active_state: _ActiveChildState | None = None,
) -> None:
    if action != "snapshot_create_pre":
        return
    tool = params.get("tool")
    config = str(params.get("config", "root"))
    target = (
        _resolve_timeshift_target()
        if tool == "timeshift"
        else _resolve_snapper_subvolume(config)
    )
    try:
        avail = _get_available_bytes(target)
    except OSError:
        return
    if avail < MIN_SNAPSHOT_BYTES:
        raise HelperValidationError(
            "LowSpace",
            f"Snapshot target '{target}' has under 5 GB free ({avail} bytes available)",
        )
    btrfs_stats = _get_btrfs_space_bytes(target, active_state)
    if btrfs_stats is not None:
        free_est, meta_avail = btrfs_stats
        if free_est < MIN_SNAPSHOT_BYTES or meta_avail < MIN_BTRFS_META_BYTES:
            raise HelperValidationError(
                "LowSpace",
                f"Btrfs space/metadata exhausted on '{target}' (est={free_est}, meta={meta_avail})",
            )


def _get_btrfs_mountpoints() -> set[str]:
    mounts: set[str] = set()
    try:
        with open(_sandbox_path("/proc/self/mountinfo"), "r", encoding="utf-8") as f:
            for line in f:
                sep = line.find(" - ")
                if sep == -1:
                    continue
                left = line[:sep].split(" ")
                right = line[sep + 3 :].split(" ")
                if len(left) >= 5 and len(right) >= 1 and right[0].lower() == "btrfs":
                    mp = (
                        left[4]
                        .replace("\\040", " ")
                        .replace("\\011", "\t")
                        .replace("\\012", "\n")
                        .replace("\\134", "\\")
                    )
                    mounts.add(mp)
    except OSError:
        pass
    return mounts


def _compute_canonical_digest(items: list[str]) -> str:
    canonical = "\n".join(sorted(items))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _probe_live_orphans(
    manager: str, active_state: _ActiveChildState | None = None
) -> set[str]:
    if manager == "pacman":
        res = _run_interruptible_probe(["pacman", "-Qdtq"], active_state)
        if res.returncode not in (0, 1):
            raise HelperValidationError(
                "CommandFailed", "Failed to probe live pacman orphans"
            )
        return {line.strip() for line in res.stdout.splitlines() if line.strip()}

    if manager == "dnf":
        dnf_bin = "dnf5" if _which("dnf5") else "dnf"
        res = _run_interruptible_probe(
            [dnf_bin, "autoremove", "--assumeno"], active_state
        )
        # dnf --assumeno returns exit 1 (aborted transaction after showing summary) or 0 when nothing to remove
        if res.returncode not in (0, 1):
            raise HelperValidationError(
                "CommandFailed", "Failed to probe live dnf autoremove set"
            )
        pkgs: set[str] = set()
        in_removing = False
        for raw in res.stdout.splitlines():
            line = raw.strip()
            if re.match(r"^(Removing|Removing unused dependencies)", line):
                in_removing = True
                continue
            if in_removing:
                if not line or line.startswith("Transaction Summary"):
                    in_removing = False
                    continue
                parts = line.split()
                if len(parts) >= 2 and not parts[0].startswith("="):
                    if PKG_NAME_RE.match(parts[0]):
                        pkgs.add(parts[0])
        return pkgs

    if manager == "apt":
        res = _run_interruptible_probe(
            ["apt-get", "-s", "autoremove"], active_state
        )
        if res.returncode != 0:
            raise HelperValidationError(
                "CommandFailed", "Failed to probe live apt autoremove set"
            )
        pkgs = set()
        for line in res.stdout.splitlines():
            if line.startswith("Remv "):
                parts = line.split()
                if len(parts) >= 2:
                    # Preserve :arch suffix for multi-arch accuracy
                    pkgs.add(parts[1])
        return pkgs

    return set()


def _probe_pending_upgrades(
    manager: str,
    app_ids: list[str] | None = None,
    active_state: _ActiveChildState | None = None,
) -> list[str] | None:
    """
    Return canonical descriptors ('source|name|arch|branch|newVersion') or None if probe unavailable.
    """
    if manager == "flatpak":
        res = _run_interruptible_probe(
            [
                "flatpak",
                "remote-ls",
                "--updates",
                "--system",
                "--columns=ref,version",
            ],
            active_state,
        )
        if res.returncode != 0:
            return None
        entries: list[str] = []
        filter_set = set(app_ids) if app_ids else None
        for raw in res.stdout.splitlines():
            line = raw.strip()
            if not line:
                continue
            parts = line.split("\t") if "\t" in line else line.split()
            ref = parts[0].strip()
            ver = parts[1].strip() if len(parts) > 1 else ""
            # ref format: app/org.example.App/x86_64/stable or org.example.App
            segs = ref.split("/")
            app_name = segs[1] if len(segs) >= 2 else ref
            arch = segs[2] if len(segs) >= 3 else ""
            branch = segs[3] if len(segs) >= 4 else ""
            if filter_set and ref not in filter_set and app_name not in filter_set:
                continue
            entries.append(f"flatpak|{app_name}|{arch}|{branch}|{ver}")
        return sorted(entries)

    if manager == "pacman":
        if not _which("checkupdates"):
            return None
        res = _run_interruptible_probe(["checkupdates"], active_state)
        if res.returncode == 2:
            return []
        if res.returncode != 0:
            return None
        entries = []
        for raw in res.stdout.splitlines():
            line = raw.strip()
            if not line:
                continue
            # name old_ver -> new_ver
            parts = line.split()
            if len(parts) >= 4 and parts[2] == "->":
                entries.append(f"pacman|{parts[0]}|||{parts[3]}")
            elif parts:
                entries.append(f"pacman|{parts[0]}|||")
        return sorted(entries)

    if manager == "dnf":
        dnf_bin = "dnf5" if _which("dnf5") else "dnf"
        res = _run_interruptible_probe(
            [dnf_bin, "check-upgrade", "-q"], active_state
        )
        if res.returncode == 0:
            return []
        if res.returncode != 100:
            return None
        entries = []
        for raw in res.stdout.splitlines():
            line = raw.strip()
            if not line:
                continue
            if line.startswith("Obsoleting Packages") or line.startswith(
                "Updating and loading"
            ):
                if line.startswith("Obsoleting Packages"):
                    break
                continue
            if line.startswith("Last metadata") or line.startswith("Security:"):
                continue
            parts = line.split()
            if len(parts) >= 2 and "." in parts[0]:
                name_arch, ver = parts[0], parts[1]
                dot = name_arch.rfind(".")
                name = name_arch[:dot]
                arch = name_arch[dot + 1 :]
                entries.append(f"dnf|{name}|{arch}||{ver}")
        return sorted(entries)

    if manager == "apt":
        res = _run_interruptible_probe(
            ["apt-get", "-s", "upgrade", "--with-new-pkgs"], active_state
        )
        if res.returncode != 0:
            return None
        entries = []
        for raw in res.stdout.splitlines():
            if raw.startswith("Inst "):
                # Inst pkg [old] (new repo [arch])
                parts = raw.split()
                if len(parts) >= 2:
                    name = parts[1]
                    m = re.search(r"\(([^ )]+)", raw)
                    new_ver = m.group(1) if m else ""
                    entries.append(f"apt|{name}|||{new_ver}")
        return sorted(entries)

    return None


def _probe_live_unused_flatpak_runtimes(
    active_state: _ActiveChildState | None = None,
) -> list[str]:
    res = _run_interruptible_probe(
        ["flatpak", "uninstall", "--system", "--unused", "--assumeno"],
        active_state,
    )
    # Collect full runtime refs matching FLATPAK_REF_RE from output
    refs: list[str] = []
    for raw in res.stdout.splitlines():
        m = re.search(r"\b((?:runtime|app)/[a-zA-Z0-9.+_:@/-]+)\b", raw)
        if m:
            refs.append(m.group(1))
    return sorted(set(refs))


def _scan_coredump_dir() -> tuple[int, str, list[str]]:
    """Safely open COREDUMP_DIR with O_NOFOLLOW | O_DIRECTORY and return (count, sha256_digest, names)."""
    dfd = os.open(_coredump_dir(), os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
    try:
        names: list[str] = []
        for entry_name in sorted(os.listdir(dfd)):
            try:
                st = os.stat(entry_name, dir_fd=dfd, follow_symlinks=False)
                if stat.S_ISREG(st.st_mode):
                    names.append(entry_name)
            except OSError:
                continue
        digest = _compute_canonical_digest(names)
        return len(names), digest, names
    finally:
        os.close(dfd)


def _clean_coredumps_scoped(params: dict[str, Any]) -> dict[str, Any]:
    expected_count = params["expected_count"]
    preview_digest = params.get("preview_digest")
    try:
        dfd = os.open(_coredump_dir(), os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
    except FileNotFoundError:
        if expected_count != 0:
            raise HelperValidationError(
                "PreviewDrifted", "Coredump directory missing since preview"
            )
        return {"deletedCount": 0}

    try:
        names: list[str] = []
        for entry_name in sorted(os.listdir(dfd)):
            try:
                st = os.stat(entry_name, dir_fd=dfd, follow_symlinks=False)
                if stat.S_ISREG(st.st_mode):
                    names.append(entry_name)
            except OSError:
                continue
        live_digest = _compute_canonical_digest(names)
        if len(names) != expected_count or (
            preview_digest and live_digest != preview_digest
        ):
            raise HelperValidationError(
                "PreviewDrifted",
                f"Live coredumps ({len(names)}) drifted from preview ({expected_count})",
            )
        deleted = 0
        for entry_name in names:
            os.unlink(entry_name, dir_fd=dfd)
            deleted += 1
        return {"deletedCount": deleted}
    finally:
        os.close(dfd)


def _verify_fwupd_updates_drift(
    params: dict[str, Any], active_state: _ActiveChildState | None = None
) -> None:
    device_ids = params["device_ids"]
    expected_versions = params["expected_versions"]
    res = _run_interruptible_probe(
        ["fwupdmgr", "get-updates", "--json"], active_state
    )
    if res.returncode not in (0, 2):
        raise HelperValidationError(
            "CommandFailed", "Failed to verify live fwupd updates before flashing"
        )
    try:
        parsed = json.loads(res.stdout or "{}")
    except json.JSONDecodeError as exc:
        raise HelperValidationError(
            "CommandFailed", f"Invalid fwupdmgr JSON output: {exc}"
        ) from exc

    live_map: dict[str, str] = {}
    for dev in parsed.get("Devices", []):
        dev_id = dev.get("DeviceId")
        releases = dev.get("Releases", [])
        if isinstance(dev_id, str) and isinstance(releases, list) and releases:
            ver = releases[0].get("Version")
            if isinstance(ver, str):
                live_map[dev_id] = ver

    for dev_id in device_ids:
        if dev_id not in live_map:
            raise HelperValidationError(
                "PreviewDrifted", f"Firmware update for '{dev_id}' is no longer pending"
            )
        if live_map[dev_id] != expected_versions.get(dev_id):
            raise HelperValidationError(
                "PreviewDrifted",
                f"Firmware target version for '{dev_id}' drifted from preview",
            )


def verify_preparing_gates(
    action: str,
    params: dict[str, Any],
    active_state: _ActiveChildState | None = None,
) -> None:
    """TOCTOU pre-flight + live preview-drift checks executed in the 'preparing' phase."""
    _check_package_lock(action, params, active_state)
    _check_power_gates(action, params)
    _check_snapshot_space(action, params, active_state)

    if action == "pkg_remove_orphans":
        manager = params["manager"]
        expected = set(params["expected_packages"])
        live = _probe_live_orphans(manager, active_state)
        if manager == "pacman":
            # Selective user-chosen subset removal permitted on pacman
            if not expected.issubset(live):
                raise HelperValidationError(
                    "PreviewDrifted",
                    "Requested packages are no longer orphans in pacman -Qdtq",
                )
        elif live != expected:
            raise HelperValidationError(
                "PreviewDrifted",
                f"Live orphan set ({len(live)}) drifted from approved preview ({len(expected)})",
            )

    if action == "pkg_upgrade" and (
        "expected_count" in params or "preview_digest" in params
    ):
        live_items = _probe_pending_upgrades(
            params["manager"], params.get("app_ids"), active_state
        )
        if live_items is None:
            raise HelperValidationError(
                "PreviewDrifted",
                f"Unable to re-verify live '{params['manager']}' updates before commit",
            )
        expected_count = params.get("expected_count")
        if expected_count is not None and len(live_items) != expected_count:
            raise HelperValidationError(
                "PreviewDrifted",
                f"Pending upgrades ({len(live_items)}) drifted from approved preview ({expected_count})",
            )
        preview_digest = params.get("preview_digest")
        if preview_digest:
            live_digest = _compute_canonical_digest(live_items)
            if live_digest != preview_digest:
                raise HelperValidationError(
                    "PreviewDrifted",
                    "Pending package versions drifted from approved preview digest",
                )

    if action == "flatpak_unused_system":
        expected_runtimes = sorted(set(params["expected_runtimes"]))
        live_unused = _probe_live_unused_flatpak_runtimes(active_state)
        if not set(expected_runtimes).issubset(set(live_unused)):
            raise HelperValidationError(
                "PreviewDrifted",
                "Unused system Flatpak runtimes drifted from approved preview",
            )

    if action == "fwupd_update":
        _verify_fwupd_updates_drift(params, active_state)


def validate_and_build_argv(
    mode: str, action: str, params: dict[str, Any]
) -> tuple[list[str] | None, bool]:
    """
    Validates action & params against strict finite allow-lists.
    Returns (argv, is_commit_guarded). argv is None for control/internal actions.
    """
    allowed = SESSION_ACTIONS if mode == "session" else FIRMWARE_ACTIONS
    if action not in allowed:
        raise HelperValidationError(
            "ValidationError",
            f"Action '{action}' is not permitted in '{mode}' mode",
        )

    if action in {"ping", "shutdown", "cancel"}:
        return None, False

    if _is_action_blocked_by_immutable_os(action, params):
        raise HelperValidationError(
            "ImmutableOs",
            "Host OS-tree mutations are disabled on immutable operating systems",
        )

    if action == "journal_vacuum":
        retention = params.get("retention", "7d")
        if not isinstance(retention, str) or not RETENTION_RE.match(retention):
            raise HelperValidationError("ValidationError", "Invalid journal retention")
        return ["journalctl", f"--vacuum-time={retention}"], False

    if action == "pkg_clean_cache":
        manager = params.get("manager")
        clean_mode = params.get("mode", "old")
        if manager not in {"dnf", "apt", "pacman", "zypper"}:
            raise HelperValidationError("ValidationError", "Unsupported manager")
        if clean_mode not in {"old", "all"}:
            raise HelperValidationError("ValidationError", "Invalid cache clean mode")
        if manager == "dnf":
            cmd = "dnf5" if _which("dnf5") else "dnf"
            return [cmd, "clean", "packages" if clean_mode == "old" else "all"], False
        if manager == "apt":
            return ["apt-get", "autoclean" if clean_mode == "old" else "clean"], False
        if manager == "pacman":
            if clean_mode == "old":
                if not _which("paccache"):
                    raise HelperValidationError(
                        "ValidationError", "paccache (pacman-contrib) is required"
                    )
                return ["paccache", "-rk2"], False
            return ["pacman", "-Sc", "--noconfirm"], False
        return ["zypper", "clean", "--all"], False

    if action == "pkg_remove_orphans":
        manager = params.get("manager")
        expected = params.get("expected_packages")
        if manager not in {"dnf", "apt", "pacman"}:
            raise HelperValidationError("ValidationError", "Unsupported manager")
        if (
            not isinstance(expected, list)
            or len(expected) == 0
            or not all(isinstance(p, str) and PKG_NAME_RE.match(p) for p in expected)
        ):
            raise HelperValidationError(
                "ValidationError", "expected_packages must be a non-empty valid list"
            )
        if manager == "dnf":
            cmd = "dnf5" if _which("dnf5") else "dnf"
            return [cmd, "autoremove", "-y"], True
        if manager == "apt":
            return ["apt-get", "autoremove", "-y"], True
        # Preserve .pacsave backups and avoid unpreviewed transitive dependency sweeps.
        return ["pacman", "-R", "--noconfirm", *expected], True

    if action == "pkg_upgrade":
        manager = params.get("manager")
        scope = params.get("scope", "system")
        allow_battery = params.get("allow_battery", False)
        expected_count = params.get("expected_count")
        preview_digest = params.get("preview_digest")
        app_ids = params.get("app_ids")
        if manager not in {"dnf", "apt", "pacman", "flatpak"}:
            raise HelperValidationError("ValidationError", "Unsupported manager")
        if scope != "system":
            raise HelperValidationError(
                "ValidationError", "Privileged upgrades require scope='system'"
            )
        if not isinstance(allow_battery, bool):
            raise HelperValidationError(
                "ValidationError", "allow_battery must be boolean"
            )
        if expected_count is not None and (
            isinstance(expected_count, bool)
            or not isinstance(expected_count, int)
            or expected_count < 0
        ):
            raise HelperValidationError(
                "ValidationError", "expected_count must be a non-negative integer"
            )
        if preview_digest is not None and (
            not isinstance(preview_digest, str) or not DIGEST_RE.match(preview_digest)
        ):
            raise HelperValidationError("ValidationError", "Invalid preview_digest")
        if app_ids is not None:
            if (
                manager != "flatpak"
                or not isinstance(app_ids, list)
                or not all(
                    isinstance(a, str) and FLATPAK_REF_RE.match(a) for a in app_ids
                )
            ):
                raise HelperValidationError("ValidationError", "Invalid flatpak app_ids list")

        if manager == "dnf":
            cmd = "dnf5" if _which("dnf5") else "dnf"
            return [cmd, "upgrade", "-y"], True
        if manager == "apt":
            return ["apt-get", "upgrade", "--with-new-pkgs", "-y"], True
        if manager == "pacman":
            return ["pacman", "-Syu", "--noconfirm"], True
        if app_ids:
            return ["flatpak", "update", "--system", "-y", *app_ids], True
        return ["flatpak", "update", "--system", "-y"], True

    if action == "flatpak_unused_system":
        expected_runtimes = params.get("expected_runtimes")
        if (
            not isinstance(expected_runtimes, list)
            or len(expected_runtimes) == 0
            or not all(
                isinstance(r, str) and FLATPAK_REF_RE.match(r)
                for r in expected_runtimes
            )
        ):
            raise HelperValidationError(
                "ValidationError",
                "expected_runtimes must be a non-empty list of Flatpak runtime refs",
            )
        return ["flatpak", "uninstall", "--system", "-y", *expected_runtimes], True

    if action == "coredump_clean":
        expected_count = params.get("expected_count")
        preview_digest = params.get("preview_digest")
        if (
            isinstance(expected_count, bool)
            or not isinstance(expected_count, int)
            or expected_count < 0
        ):
            raise HelperValidationError(
                "ValidationError", "coredump_clean requires non-negative expected_count"
            )
        if preview_digest is not None and (
            not isinstance(preview_digest, str) or not DIGEST_RE.match(preview_digest)
        ):
            raise HelperValidationError("ValidationError", "Invalid preview_digest")
        return None, False

    if action == "snapshot_create_pre":
        tool = params.get("tool")
        config = params.get("config", "root")
        job_id = params.get("job_id", "")
        desc = params.get("description", "Prune pre-update")
        if not isinstance(config, str) or not SNAPPER_CONFIG_RE.match(config):
            raise HelperValidationError("ValidationError", "Invalid snapper config")
        if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
            raise HelperValidationError("ValidationError", "Invalid job_id")
        if not isinstance(desc, str) or not SAFE_DESC_RE.match(desc):
            raise HelperValidationError("ValidationError", "Invalid description")
        if tool == "snapper":
            return [
                "snapper",
                "-c",
                config,
                "create",
                "--type",
                "pre",
                "--print-number",
                "--description",
                f"{desc} ({job_id})",
            ], False
        if tool == "timeshift":
            return [
                "timeshift",
                "--create",
                "--comments",
                f"{desc} ({job_id})",
                "--scripted",
            ], False
        raise HelperValidationError("ValidationError", "Unsupported snapshot tool")

    if action == "snapshot_create_post":
        tool = params.get("tool")
        config = params.get("config", "root")
        pre_id = params.get("pre_id")
        job_id = params.get("job_id", "")
        desc = params.get("description", "Prune post-update")
        failed = params.get("failed", False)
        if tool not in {"snapper", "timeshift"}:
            raise HelperValidationError("ValidationError", "Unsupported snapshot tool")
        if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
            raise HelperValidationError("ValidationError", "Invalid job_id")
        if not isinstance(desc, str) or not SAFE_DESC_RE.match(desc):
            raise HelperValidationError("ValidationError", "Invalid description")
        if not isinstance(failed, bool):
            raise HelperValidationError("ValidationError", "Invalid failed flag")
        suffix = f" ({job_id}) [failed]" if failed else f" ({job_id})"

        if tool == "timeshift":
            return [
                "timeshift",
                "--create",
                "--comments",
                f"{desc}{suffix}",
                "--scripted",
            ], False

        if not isinstance(config, str) or not SNAPPER_CONFIG_RE.match(config):
            raise HelperValidationError("ValidationError", "Invalid snapper config")
        if isinstance(pre_id, bool) or not isinstance(pre_id, int) or pre_id <= 0:
            raise HelperValidationError("ValidationError", "Invalid pre_id")
        return [
            "snapper",
            "-c",
            config,
            "create",
            "--type",
            "post",
            "--pre-number",
            str(pre_id),
            "--print-number",
            "--description",
            f"{desc}{suffix}",
        ], False

    if action == "btrfs_subvolume_list":
        mount_path = params.get("mount_path", "/")
        if not isinstance(mount_path, str) or not mount_path.startswith("/"):
            raise HelperValidationError("ValidationError", "Invalid mount_path")
        allowed_mounts = _get_btrfs_mountpoints()
        if allowed_mounts and mount_path not in allowed_mounts:
            raise HelperValidationError(
                "ValidationError",
                f"Mount '{mount_path}' is not an active btrfs mountpoint",
            )
        return ["btrfs", "subvolume", "list", mount_path], False

    if action == "fwupd_refresh":
        return ["fwupdmgr", "refresh", "--force"], False

    if action == "fwupd_update":
        device_ids = params.get("device_ids")
        expected_versions = params.get("expected_versions")
        preview_digest = params.get("preview_digest")
        if (
            not isinstance(device_ids, list)
            or len(device_ids) == 0
            or not all(
                isinstance(d, str) and DEVICE_ID_RE.match(d) for d in device_ids
            )
        ):
            raise HelperValidationError(
                "ValidationError", "fwupd_update requires non-empty device_ids"
            )
        if not isinstance(expected_versions, dict) or not all(
            d in expected_versions
            and isinstance(expected_versions[d], str)
            and VERSION_RE.match(expected_versions[d])
            for d in device_ids
        ):
            raise HelperValidationError(
                "ValidationError",
                "fwupd_update requires expected_versions matching every device_id",
            )
        if preview_digest is not None and (
            not isinstance(preview_digest, str) or not DIGEST_RE.match(preview_digest)
        ):
            raise HelperValidationError("ValidationError", "Invalid preview_digest")
        return ["fwupdmgr", "update", *device_ids, "-y", "--no-reboot-check"], True

    raise HelperValidationError("ValidationError", "Unhandled action")


def _extract_snapshot_id(
    action: str, tail_lines: collections.deque[str]
) -> str | int | None:
    if action in {"snapshot_create_pre", "snapshot_create_post"}:
        for line in reversed(tail_lines):
            stripped = line.strip()
            if stripped.isdigit():
                return int(stripped)
            match = re.search(
                r"(?:Created|Tagged)\s+snapshot\s+'?([0-9A-Za-z._-]+)'?|Snapshot saved.*?([0-9A-Za-z._-]+)",
                stripped,
            )
            if match:
                return match.group(1) or match.group(2)
    return None


def _run_subcommand_multiplexed(
    req_id: str,
    action: str,
    params: dict[str, Any],
    argv: list[str] | None,
    commit_guarded: bool,
    active_state: _ActiveChildState,
    stop_event: threading.Event | None = None,
) -> None:
    effective_stop = stop_event if stop_event is not None else active_state.stop_event
    aborted_early = False
    prev_stop_event: threading.Event | None = None
    with active_state.lock:
        prev_stop_event = active_state.stop_event
        already_cancelled = (
            (active_state.req_id == req_id and active_state.cancelled)
            or (req_id in active_state.cancelled_ids)
        )
        if already_cancelled or (
            effective_stop is not None and effective_stop.is_set()
        ):
            aborted_early = True
            if active_state.req_id == req_id:
                active_state.proc = None
                active_state.req_id = None
                active_state.commit_guarded = False
                active_state.cancelled = False
            active_state.cancelled_ids.discard(req_id)
        else:
            if stop_event is not None:
                active_state.stop_event = stop_event
            active_state.req_id = req_id
            active_state.proc = None
            active_state.commit_guarded = False
            active_state.cancelled = False

    if aborted_early:
        emit(
            {
                "type": "error",
                "id": req_id,
                "code": "Cancelled",
                "message": "Cancelled before preparing phase",
            }
        )
        return

    sel: selectors.BaseSelector | None = None
    proc: subprocess.Popen[str] | None = None
    proc_waited = False
    try:
        emit(
            {
                "type": "phase",
                "id": req_id,
                "phase": "preparing",
                "cancel_mode": "immediate",
            }
        )

        verify_preparing_gates(action, params, active_state)

        if action == "coredump_clean":
            with active_state.lock:
                if active_state._is_aborted_locked(True):
                    raise HelperValidationError(
                        "Cancelled", "Cancelled during preparing phase"
                    )
            emit(
                {
                    "type": "phase",
                    "id": req_id,
                    "phase": "committing",
                    "cancel_mode": "immediate",
                }
            )
            result_data = _clean_coredumps_scoped(params)
            emit(
                {
                    "type": "phase",
                    "id": req_id,
                    "phase": "verifying",
                    "cancel_mode": "immediate",
                }
            )
            emit({"type": "result", "id": req_id, "ok": True, "data": result_data})
            return

        if argv is None:
            return

        with active_state.lock:
            if active_state._is_aborted_locked(True):
                raise HelperValidationError(
                    "Cancelled", "Cancelled during preparing phase"
                )
            active_state.commit_guarded = commit_guarded

        if commit_guarded:
            emit(
                {
                    "type": "phase",
                    "id": req_id,
                    "phase": "committing",
                    "cancel_mode": "commit-guarded",
                }
            )

        proc = _spawn_tracked_popen(
            argv,
            active_state,
            check_stop_event=not commit_guarded,
            cancel_message=(
                "Command cancelled"
                if commit_guarded
                else "Cancelled during preparing phase"
            ),
            stop_event=effective_stop,
        )

        sel = selectors.DefaultSelector()
        if proc.stdout:
            sel.register(proc.stdout, selectors.EVENT_READ, data="stdout")
        if proc.stderr:
            sel.register(proc.stderr, selectors.EVENT_READ, data="stderr")

        stdout_line_count = 0
        tail_lines: collections.deque[str] = collections.deque(maxlen=16)

        while sel.get_map():
            for key, _events in sel.select():
                stream_name = key.data
                file_obj = key.fileobj
                line = file_obj.readline()  # type: ignore[union-attr]
                if not line:
                    sel.unregister(file_obj)
                    file_obj.close()  # type: ignore[union-attr]
                    continue
                clean = line.rstrip("\r\n")
                if stream_name == "stdout":
                    stdout_line_count += 1
                    tail_lines.append(clean)
                emit(
                    {"type": "log", "id": req_id, "stream": stream_name, "line": clean}
                )

        exit_code = proc.wait()
        proc_waited = True
        with active_state.lock:
            was_cancelled = active_state.cancelled or (
                req_id in active_state.cancelled_ids
            )
            active_state.proc = None
            active_state.req_id = None
            active_state.commit_guarded = False
            active_state.cancelled = False
            active_state.cancelled_ids.discard(req_id)

        if was_cancelled:
            raise HelperValidationError("Cancelled", "Command cancelled")

        if action == "fwupd_update" and exit_code == 2:
            emit(
                {
                    "type": "result",
                    "id": req_id,
                    "ok": True,
                    "data": {
                        "exitCode": 2,
                        "noOp": True,
                        "stdoutLines": stdout_line_count,
                    },
                }
            )
            return

        if exit_code != 0:
            raise HelperValidationError(
                "CommandFailed", f"Command exited with code {exit_code}"
            )

        emit(
            {
                "type": "phase",
                "id": req_id,
                "phase": "verifying",
                "cancel_mode": "immediate",
            }
        )

        data: dict[str, Any] = {
            "exitCode": exit_code,
            "stdoutLines": stdout_line_count,
        }
        snap_id = _extract_snapshot_id(action, tail_lines)
        if snap_id is not None:
            data["snapshotId"] = snap_id

        emit({"type": "result", "id": req_id, "ok": True, "data": data})
    except HelperValidationError as exc:
        emit({"type": "error", "id": req_id, "code": exc.code, "message": exc.message})
    finally:
        if sel is not None:
            try:
                for key in list(sel.get_map().values()):
                    try:
                        sel.unregister(key.fileobj)
                    except Exception:
                        pass
                sel.close()
            except Exception:
                pass
        if proc is not None:
            if not proc_waited:
                _cleanup_aborted_proc(proc)
            else:
                for pipe in (proc.stdout, proc.stderr):
                    if pipe is not None:
                        try:
                            pipe.close()
                        except Exception:
                            pass
        active_state.finish_request(req_id, prev_stop_event)


def main(mode: str) -> int:
    install_pdeathsig()
    stop_event = threading.Event()
    active_state = _ActiveChildState(stop_event=stop_event)
    work_queue: collections.deque[dict[str, Any]] = collections.deque()
    queue_cond = threading.Condition(active_state.lock)

    def on_sigterm(_signum: int, _frame: Any) -> None:
        stop_event.set()
        active_state.kill_group()
        with queue_cond:
            queue_cond.notify_all()

    signal.signal(signal.SIGTERM, on_sigterm)

    emit({"type": "ready", "protocol": 1, "mode": mode, "pid": os.getpid()})

    def stdin_reader() -> None:
        for raw_line in sys.stdin.buffer:
            if len(raw_line) > MAX_FRAME_BYTES:
                emit(
                    {
                        "type": "error",
                        "id": "unknown",
                        "code": "ValidationError",
                        "message": "Frame exceeds 65536 byte limit",
                    }
                )
                continue

            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line:
                continue

            try:
                req = json.loads(line)
            except json.JSONDecodeError:
                emit(
                    {
                        "type": "error",
                        "id": "unknown",
                        "code": "ValidationError",
                        "message": "Invalid JSON frame",
                    }
                )
                continue

            if not isinstance(req, dict):
                emit(
                    {
                        "type": "error",
                        "id": "unknown",
                        "code": "ValidationError",
                        "message": "Request must be a JSON object",
                    }
                )
                continue

            unknown_keys = set(req.keys()) - ALLOWED_REQ_KEYS
            req_id = req.get("id")
            if unknown_keys:
                emit(
                    {
                        "type": "error",
                        "id": req_id if isinstance(req_id, str) else "unknown",
                        "code": "ValidationError",
                        "message": f"Unknown request key(s): {', '.join(sorted(unknown_keys))}",
                    }
                )
                continue

            action = req.get("action")
            params = req.get("params", {})
            if not isinstance(req_id, str) or not isinstance(action, str):
                emit(
                    {
                        "type": "error",
                        "id": "unknown",
                        "code": "ValidationError",
                        "message": "Missing string 'id' or 'action'",
                    }
                )
                continue
            if not isinstance(params, dict):
                emit(
                    {
                        "type": "error",
                        "id": req_id,
                        "code": "ValidationError",
                        "message": "'params' must be an object",
                    }
                )
                continue

            if action == "ping":
                emit(
                    {"type": "result", "id": req_id, "ok": True, "data": {"pong": True}}
                )
                continue

            if action == "cancel":
                target_id = req.get("target_id")
                if not isinstance(target_id, str):
                    emit(
                        {
                            "type": "error",
                            "id": req_id,
                            "code": "ValidationError",
                            "message": "cancel requires string 'target_id'",
                        }
                    )
                    continue
                dequeued_ids: list[str] = []
                cancelled_now = False
                deferred = False
                proc_to_terminate: subprocess.Popen[str] | None = None
                with queue_cond:
                    kept: list[dict[str, Any]] = []
                    for queued_req in work_queue:
                        if queued_req.get("id") == target_id:
                            dequeued_ids.append(target_id)
                        else:
                            kept.append(queued_req)
                    if dequeued_ids:
                        work_queue.clear()
                        work_queue.extend(kept)
                        cancelled_now = True
                    else:
                        cancelled_now, deferred, proc_to_terminate = (
                            active_state._begin_cancel_locked(target_id)
                        )
                if proc_to_terminate and proc_to_terminate.poll() is None:
                    active_state._terminate_proc_group(proc_to_terminate)
                for cancelled_id in dequeued_ids:
                    emit(
                        {
                            "type": "error",
                            "id": cancelled_id,
                            "code": "Cancelled",
                            "message": "Cancelled while queued",
                        }
                    )
                if deferred:
                    emit(
                        {
                            "type": "cancel_deferred",
                            "id": target_id,
                            "reason": "committing",
                        }
                    )
                    emit(
                        {
                            "type": "error",
                            "id": req_id,
                            "code": "CommitGuarded",
                            "message": "Target command is in committing phase",
                        }
                    )
                else:
                    emit(
                        {
                            "type": "result",
                            "id": req_id,
                            "ok": True,
                            "data": {
                                "cancelled": cancelled_now,
                                "target_id": target_id,
                            },
                        }
                    )
                continue

            if action == "shutdown":
                with active_state.lock:
                    guarded = active_state.commit_guarded
                if guarded:
                    emit(
                        {
                            "type": "error",
                            "id": req_id,
                            "code": "CommitGuarded",
                            "message": "Cannot shutdown immediately while commit is active",
                        }
                    )
                    stop_event.set()
                    with queue_cond:
                        queue_cond.notify_all()
                    break
                emit(
                    {
                        "type": "result",
                        "id": req_id,
                        "ok": True,
                        "data": {"closing": True},
                    }
                )
                stop_event.set()
                with queue_cond:
                    queue_cond.notify_all()
                break

            with queue_cond:
                work_queue.append(req)
                queue_cond.notify()

        stop_event.set()
        active_state.kill_group()
        with queue_cond:
            queue_cond.notify_all()

    reader_thread = threading.Thread(target=stdin_reader, daemon=True)
    reader_thread.start()

    while not stop_event.is_set():
        req_to_run: dict[str, Any] | None = None
        with queue_cond:
            while not work_queue and not stop_event.is_set():
                queue_cond.wait(timeout=0.5)
            if stop_event.is_set():
                break
            if work_queue:
                req_to_run = work_queue.popleft()
                active_state.begin_request(req_to_run["id"])

        if req_to_run is None:
            continue

        req_id = req_to_run["id"]
        action = req_to_run["action"]
        params = req_to_run.get("params", {})

        try:
            argv, guarded = validate_and_build_argv(mode, action, params)
            if argv is not None or action == "coredump_clean":
                _run_subcommand_multiplexed(
                    req_id, action, params, argv, guarded, active_state, stop_event
                )
        except HelperValidationError as exc:
            active_state.finish_request(req_id, stop_event)
            emit(
                {
                    "type": "error",
                    "id": req_id,
                    "code": exc.code,
                    "message": exc.message,
                }
            )
        except Exception as exc:
            active_state.finish_request(req_id, stop_event)
            emit(
                {
                    "type": "error",
                    "id": req_id,
                    "code": "CommandFailed",
                    "message": str(exc),
                }
            )
        finally:
            active_state.finish_request(req_id, stop_event)

    return 0
