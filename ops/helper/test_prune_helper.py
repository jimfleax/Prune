import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import prune_helper_core as core
import prune_helper_installer as installer


class TestPruneHelperCore(unittest.TestCase):
    def test_session_vs_firmware_isolation(self):
        with self.assertRaises(core.HelperValidationError) as ctx:
            core.validate_and_build_argv("session", "fwupd_update", {})
        self.assertEqual(ctx.exception.code, "ValidationError")

        with self.assertRaises(core.HelperValidationError) as ctx2:
            core.validate_and_build_argv("firmware", "journal_vacuum", {"retention": "7d"})
        self.assertEqual(ctx2.exception.code, "ValidationError")

    def test_journal_vacuum_validation(self):
        with mock.patch.object(core, "is_immutable_os", return_value=False):
            argv, guarded = core.validate_and_build_argv(
                "session", "journal_vacuum", {"retention": "7d"}
            )
            self.assertEqual(argv, ["journalctl", "--vacuum-time=7d"])
            self.assertFalse(guarded)

            with self.assertRaises(core.HelperValidationError):
                core.validate_and_build_argv(
                    "session", "journal_vacuum", {"retention": "0s"}
                )

            with self.assertRaises(core.HelperValidationError):
                core.validate_and_build_argv(
                    "session", "journal_vacuum", {"retention": "7d; rm -rf /"}
                )

    def test_pkg_remove_orphans_and_live_drift_check(self):
        with mock.patch.object(core, "is_immutable_os", return_value=False):
            with self.assertRaises(core.HelperValidationError):
                core.validate_and_build_argv(
                    "session",
                    "pkg_remove_orphans",
                    {"manager": "pacman", "expected_packages": []},
                )

            with self.assertRaises(core.HelperValidationError):
                core.validate_and_build_argv(
                    "session",
                    "pkg_remove_orphans",
                    {"manager": "pacman", "expected_packages": ["bad;pkg"]},
                )

            argv, guarded = core.validate_and_build_argv(
                "session",
                "pkg_remove_orphans",
                {"manager": "pacman", "expected_packages": ["libfoo", "bar-1.2"]},
            )
            self.assertEqual(argv, ["pacman", "-R", "--noconfirm", "libfoo", "bar-1.2"])
            self.assertTrue(guarded)

            # Selective subset of pacman orphans is allowed (not rejected by live != expected)
            with (
                mock.patch.object(core, "_check_package_lock"),
                mock.patch.object(core, "_check_power_gates"),
                mock.patch.object(core, "_probe_live_orphans", return_value={"libfoo", "bar-1.2", "extra"}),
            ):
                core.verify_preparing_gates(
                    "pkg_remove_orphans",
                    {"manager": "pacman", "expected_packages": ["libfoo"]},
                )

            with (
                mock.patch.object(core, "_check_package_lock"),
                mock.patch.object(core, "_check_power_gates"),
                mock.patch.object(core, "_probe_live_orphans", return_value={"libfoo"}),
                self.assertRaises(core.HelperValidationError) as drift,
            ):
                core.verify_preparing_gates(
                    "pkg_remove_orphans",
                    {"manager": "pacman", "expected_packages": ["libfoo", "glibc"]},
                )
            self.assertEqual(drift.exception.code, "PreviewDrifted")

    def test_pkg_upgrade_scope_app_ids_and_drift(self):
        with mock.patch.object(core, "is_immutable_os", return_value=False):
            with self.assertRaises(core.HelperValidationError):
                core.validate_and_build_argv(
                    "session",
                    "pkg_upgrade",
                    {"manager": "flatpak", "scope": "user"},
                )

            argv, guarded = core.validate_and_build_argv(
                "session",
                "pkg_upgrade",
                {
                    "manager": "flatpak",
                    "scope": "system",
                    "app_ids": ["org.mozilla.firefox"],
                    "expected_count": 1,
                },
            )
            self.assertEqual(
                argv,
                ["flatpak", "update", "--system", "-y", "org.mozilla.firefox"],
            )
            self.assertTrue(guarded)

            with (
                mock.patch.object(core, "_check_package_lock"),
                mock.patch.object(core, "_check_power_gates"),
                mock.patch.object(core, "_probe_pending_upgrades", return_value=["dnf|bash|x86_64||5.2"]),
                self.assertRaises(core.HelperValidationError) as drift,
            ):
                core.verify_preparing_gates(
                    "pkg_upgrade",
                    {"manager": "dnf", "scope": "system", "expected_count": 2},
                )
            self.assertEqual(drift.exception.code, "PreviewDrifted")

            # Fail-closed when pending probe returns None + check preview_digest mismatch
            with (
                mock.patch.object(core, "_check_package_lock"),
                mock.patch.object(core, "_check_power_gates"),
                mock.patch.object(core, "_probe_pending_upgrades", return_value=None),
                self.assertRaises(core.HelperValidationError) as none_err,
            ):
                core.verify_preparing_gates(
                    "pkg_upgrade",
                    {"manager": "pacman", "scope": "system", "expected_count": 1},
                )
            self.assertEqual(none_err.exception.code, "PreviewDrifted")

            # APT uses --with-new-pkgs
            apt_argv, _ = core.validate_and_build_argv("session", "pkg_upgrade", {"manager": "apt", "scope": "system"})
            self.assertEqual(apt_argv, ["apt-get", "upgrade", "--with-new-pkgs", "-y"])

    def test_immutable_os_blocks_host_mutations_only(self):
        with mock.patch.object(core, "is_immutable_os", return_value=True):
            with self.assertRaises(core.HelperValidationError) as ctx:
                core.validate_and_build_argv("session", "pkg_upgrade", {"manager": "dnf"})
            self.assertEqual(ctx.exception.code, "ImmutableOs")

            # System Flatpak updates, /var journal cleanup, and fwupd remain allowed.
            argv_flatpak, _ = core.validate_and_build_argv(
                "session", "pkg_upgrade", {"manager": "flatpak", "scope": "system"}
            )
            self.assertEqual(argv_flatpak, ["flatpak", "update", "--system", "-y"])

            argv_journal, _ = core.validate_and_build_argv(
                "session", "journal_vacuum", {"retention": "7d"}
            )
            self.assertEqual(argv_journal, ["journalctl", "--vacuum-time=7d"])

            argv_fw, _ = core.validate_and_build_argv(
                "firmware",
                "fwupd_update",
                {"device_ids": ["dev-1234"], "expected_versions": {"dev-1234": "1.0.0"}},
            )
            self.assertEqual(argv_fw, ["fwupdmgr", "update", "dev-1234", "-y", "--no-reboot-check"])

            argv_ro, _ = core.validate_and_build_argv("session", "btrfs_subvolume_list", {})
            self.assertEqual(argv_ro, ["btrfs", "subvolume", "list", "/"])

    def test_snapshot_config_and_timeshift_scripted(self):
        with mock.patch.object(core, "is_immutable_os", return_value=False):
            argv_snapper, guarded = core.validate_and_build_argv(
                "session",
                "snapshot_create_pre",
                {"tool": "snapper", "config": "home", "job_id": "job_1234", "description": "Pre"},
            )
            self.assertFalse(guarded)
            self.assertEqual(argv_snapper[:4], ["snapper", "-c", "home", "create"])

            argv_ts, _ = core.validate_and_build_argv(
                "session",
                "snapshot_create_pre",
                {"tool": "timeshift", "job_id": "job_1234", "description": "Pre"},
            )
            self.assertIn("--scripted", argv_ts)

            argv_ts_post, _ = core.validate_and_build_argv(
                "session",
                "snapshot_create_post",
                {"tool": "timeshift", "job_id": "job_1234", "description": "Post", "failed": True},
            )
            self.assertIn("--scripted", argv_ts_post)

            with (
                mock.patch.object(core, "_get_available_bytes", return_value=2 * 1024**3),
                self.assertRaises(core.HelperValidationError) as low,
            ):
                core.verify_preparing_gates("snapshot_create_pre", {"tool": "snapper"})
            self.assertEqual(low.exception.code, "LowSpace")

    def test_preparing_cancel_scoped_coredumps_flatpak_and_fwupd(self):
        # 1. Cancel during preparing when proc is None marks state cancelled & emits Cancelled
        state = core._ActiveChildState()
        with state.lock:
            state.req_id = "req_prep"
        cancelled_now, deferred = state.request_cancel("req_prep")
        self.assertTrue(cancelled_now)
        self.assertFalse(deferred)
        with self.assertRaises(core.HelperValidationError) as prep_err:
            core._run_interruptible_probe([sys.executable, "-c", "print(1)"], state)
        self.assertEqual(prep_err.exception.code, "Cancelled")

        # 2. Scoped coredump_clean deletes regular files inside dirfd only & checks digest
        with tempfile.TemporaryDirectory(prefix="prune-coredump-") as cd_dir:
            with open(os.path.join(cd_dir, "core.1234.zst"), "wb") as f:
                f.write(b"dump")
            os.mkdir(os.path.join(cd_dir, "keep-subdir"))
            with mock.patch.object(core, "COREDUMP_DIR", cd_dir):
                cnt, digest, _names = core._scan_coredump_dir()
                self.assertEqual(cnt, 1)
                res = core._clean_coredumps_scoped({"expected_count": 1, "preview_digest": digest})
                self.assertEqual(res["deletedCount"], 1)
                self.assertFalse(os.path.exists(os.path.join(cd_dir, "core.1234.zst")))
                self.assertTrue(os.path.isdir(os.path.join(cd_dir, "keep-subdir")))

        # 3. flatpak_unused_system requires expected_runtimes & sets commit_guarded=True
        with mock.patch.object(core, "is_immutable_os", return_value=False):
            argv_fp, guarded = core.validate_and_build_argv(
                "session",
                "flatpak_unused_system",
                {"expected_runtimes": ["runtime/org.gnome.Platform/x86_64/46"]},
            )
            self.assertEqual(
                argv_fp,
                ["flatpak", "uninstall", "--system", "-y", "runtime/org.gnome.Platform/x86_64/46"],
            )
            self.assertTrue(guarded)

        # 4. fwupd_update scopes device_ids & requires expected_versions
        argv_fw, guarded_fw = core.validate_and_build_argv(
            "firmware",
            "fwupd_update",
            {
                "device_ids": ["dev-1234"],
                "expected_versions": {"dev-1234": "1.2.3"},
            },
        )
        self.assertEqual(argv_fw, ["fwupdmgr", "update", "dev-1234", "-y", "--no-reboot-check"])
        self.assertTrue(guarded_fw)

    def test_power_gates_and_posix_flock_probe(self):
        with (
            mock.patch.object(core, "_probe_power_supply", return_value=(False, 22)),
            self.assertRaises(core.HelperValidationError) as ac_err,
        ):
            core.verify_preparing_gates("fwupd_update", {})
        self.assertEqual(ac_err.exception.code, "AcRequired")

        with (
            mock.patch.object(core, "_probe_power_supply", return_value=(False, 22)),
            mock.patch.object(core, "_check_package_lock"),
            self.assertRaises(core.HelperValidationError) as batt_err,
        ):
            core.verify_preparing_gates("pkg_upgrade", {"manager": "dnf", "allow_battery": False})
        self.assertEqual(batt_err.exception.code, "BatteryLow")

        fd, lock_path = tempfile.mkstemp(prefix="prune-flock-test-")
        os.close(fd)
        try:
            self.assertFalse(core._is_posix_lock_held(lock_path))
            holder = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    f"import fcntl, sys, time; f = open({lock_path!r}, 'r+'); "
                    "fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB); "
                    "print('LOCKED', flush=True); time.sleep(5)",
                ],
                stdout=subprocess.PIPE,
                text=True,
            )
            try:
                assert holder.stdout is not None
                self.assertEqual(holder.stdout.readline().strip(), "LOCKED")
                self.assertTrue(core._is_posix_lock_held(lock_path))
            finally:
                holder.terminate()
                holder.wait(timeout=2)
                if holder.stdout:
                    holder.stdout.close()
        finally:
            os.unlink(lock_path)

    def test_emit_caps_frame_size_under_64kb(self):
        buf = io.BytesIO()
        fake_stdout = mock.MagicMock()
        fake_stdout.buffer = buf
        with mock.patch.object(core.sys, "stdout", fake_stdout):
            core.emit({"type": "log", "id": "req_1", "stream": "stdout", "line": "A" * 100_000})
        raw = buf.getvalue()
        self.assertLessEqual(len(raw), core.MAX_FRAME_BYTES)
        parsed = json.loads(raw.decode("utf-8"))
        self.assertTrue(parsed["line"].endswith("... [truncated]"))

    def test_multiplexed_io_handles_large_stderr_and_live_cancel(self):
        # 1. >64 KB stderr before stdout closes must not deadlock (real sandbox probes).
        # 2. Live cancel terminates active immediate child pgid cleanly.
        import time

        sandbox = self._create_sandbox()
        helper_proc = None
        try:
            ac_dir = os.path.join(sandbox, "sys/class/power_supply/AC")
            os.makedirs(ac_dir, exist_ok=True)
            with open(os.path.join(ac_dir, "type"), "w", encoding="utf-8") as fh:
                fh.write("Mains\n")
            with open(os.path.join(ac_dir, "online"), "w", encoding="utf-8") as fh:
                fh.write("1\n")

            snap_root = os.path.join(sandbox, "snap-root")
            os.makedirs(snap_root, exist_ok=True)
            os.makedirs(os.path.join(sandbox, "etc/snapper/configs"), exist_ok=True)
            with open(
                os.path.join(sandbox, "etc/snapper/configs/root"),
                "w",
                encoding="utf-8",
            ) as fh:
                fh.write(f'SUBVOLUME="{snap_root}"\n')

            bin_dir = os.path.join(sandbox, "bin")
            os.makedirs(bin_dir, exist_ok=True)

            btrfs_shim = os.path.join(bin_dir, "btrfs")
            with open(btrfs_shim, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "print('Free (estimated): 10737418240')\n"
                    "print('Device unallocated: 2147483648')\n"
                    "print('Metadata,single: Size:1073741824, Used:100000000')\n"
                )
            os.chmod(btrfs_shim, 0o755)

            snapper_shim = os.path.join(bin_dir, "snapper")
            with open(snapper_shim, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "import sys\n"
                    "sys.stderr.write(('E' * 128 + '\\n') * 700)\n"
                    "sys.stderr.flush()\n"
                    "sys.stdout.write('42\\n')\n"
                    "sys.stdout.flush()\n"
                )
            os.chmod(snapper_shim, 0o755)

            pid_file = os.path.join(sandbox, "cancel_pids.json")
            journal_shim = os.path.join(bin_dir, "journalctl")
            with open(journal_shim, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "import json, os, subprocess, time\n"
                    "child = subprocess.Popen(['sleep', '30'])\n"
                    f"with open({pid_file!r}, 'w', encoding='utf-8') as f:\n"
                    "    json.dump({'parent': os.getpid(), 'child': child.pid}, f)\n"
                    "print('READY', flush=True)\n"
                    "time.sleep(30)\n"
                )
            os.chmod(journal_shim, 0o755)

            helper_env = dict(os.environ)
            helper_env["PRUNE_HELPER_TEST_SANDBOX"] = sandbox
            helper_proc = subprocess.Popen(
                [
                    sys.executable,
                    "-u",
                    "-c",
                    f"import sys; sys.path.insert(0, {os.path.dirname(os.path.abspath(__file__))!r}); import prune_helper_core as c; c.main('session')",
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=helper_env,
            )
            assert helper_proc.stdin and helper_proc.stdout

            ready = json.loads(helper_proc.stdout.readline())
            self.assertEqual(ready["type"], "ready")

            # Send unknown key -> rejected with ValidationError
            helper_proc.stdin.write(
                json.dumps({"id": "req_bad", "action": "ping", "evil": 1}) + "\n"
            )
            helper_proc.stdin.flush()
            bad_res = json.loads(helper_proc.stdout.readline())
            self.assertEqual(bad_res["type"], "error")
            self.assertEqual(bad_res["code"], "ValidationError")

            # 1. Multiplexed execution of snapshot_create_pre with >64KB stderr via real sandbox probes
            helper_proc.stdin.write(
                json.dumps(
                    {
                        "id": "req_snap",
                        "action": "snapshot_create_pre",
                        "params": {
                            "tool": "snapper",
                            "config": "root",
                            "job_id": "job_sandbox_1",
                        },
                    }
                )
                + "\n"
            )
            helper_proc.stdin.flush()
            stderr_lines = 0
            snap_result = None
            while True:
                frame = json.loads(helper_proc.stdout.readline())
                if frame.get("id") != "req_snap":
                    continue
                if frame.get("type") == "log" and frame.get("stream") == "stderr":
                    stderr_lines += 1
                elif frame.get("type") == "result":
                    snap_result = frame
                    break
                elif frame.get("type") == "error":
                    self.fail(f"Unexpected snapshot error frame: {frame}")
            self.assertEqual(stderr_lines, 700)
            assert snap_result is not None
            self.assertEqual(snap_result["data"]["snapshotId"], 42)

            # 2. Live cancel terminates active immediate child pgid cleanly
            helper_proc.stdin.write(
                json.dumps(
                    {
                        "id": "req_j",
                        "action": "journal_vacuum",
                        "params": {"retention": "7d"},
                    }
                )
                + "\n"
            )
            helper_proc.stdin.flush()
            while True:
                frame = json.loads(helper_proc.stdout.readline())
                if (
                    frame.get("id") == "req_j"
                    and frame.get("type") == "log"
                    and frame.get("line") == "READY"
                ):
                    break

            with open(pid_file, "r", encoding="utf-8") as fh:
                pids = json.load(fh)

            helper_proc.stdin.write(
                json.dumps(
                    {
                        "id": "req_cancel",
                        "action": "cancel",
                        "target_id": "req_j",
                    }
                )
                + "\n"
            )
            helper_proc.stdin.flush()

            cancel_ack = None
            cancelled_err = None
            while cancel_ack is None or cancelled_err is None:
                frame = json.loads(helper_proc.stdout.readline())
                if frame.get("id") == "req_cancel" and frame.get("type") == "result":
                    cancel_ack = frame
                elif frame.get("id") == "req_j" and frame.get("type") == "error":
                    cancelled_err = frame
            self.assertTrue(cancel_ack["data"]["cancelled"])
            self.assertEqual(cancelled_err["code"], "Cancelled")

            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                alive = []
                for p in (pids["parent"], pids["child"]):
                    try:
                        os.kill(p, 0)
                        alive.append(p)
                    except ProcessLookupError:
                        pass
                if not alive:
                    break
                time.sleep(0.02)
            for p in (pids["parent"], pids["child"]):
                with self.assertRaises(ProcessLookupError):
                    os.kill(p, 0)

            helper_proc.stdin.write(
                json.dumps({"id": "req_shut", "action": "shutdown"}) + "\n"
            )
            helper_proc.stdin.flush()
            shut = json.loads(helper_proc.stdout.readline())
            self.assertEqual(shut["type"], "result")
            self.assertEqual(helper_proc.wait(timeout=3), 0)
        finally:
            if helper_proc is not None:
                if helper_proc.poll() is None:
                    helper_proc.kill()
                    helper_proc.wait(timeout=2)
                for pipe in (helper_proc.stdin, helper_proc.stdout, helper_proc.stderr):
                    if pipe:
                        pipe.close()
            self._cleanup_sandbox(sandbox)

    def test_scrubbed_env_drops_dangerous_vars(self):
        self.assertNotIn("LD_PRELOAD", core.SCRUBBED_ENV)
        self.assertNotIn("PYTHONPATH", core.SCRUBBED_ENV)
        self.assertEqual(core.SCRUBBED_ENV["PATH"], "/usr/sbin:/usr/bin:/sbin:/bin")
        self.assertEqual(core.SCRUBBED_ENV["DEBIAN_FRONTEND"], "noninteractive")

    def test_atomic_helper_installer_manifest_verification(self):
        import base64
        import hashlib

        files = [
            ("/usr/lib/prune/prune_helper_core.py", b"# core\n", 0o644),
            ("/usr/lib/prune/prune-helper-session", b"#!/usr/bin/env python3\n", 0o755),
            ("/usr/lib/prune/prune-helper-firmware", b"#!/usr/bin/env python3\n", 0o755),
            ("/usr/share/polkit-1/actions/dev.prune.linux.policy", b"<policyconfig/>\n", 0o644),
        ]
        manifest = [
            {
                "targetPath": path,
                "sha256": hashlib.sha256(content).hexdigest(),
                "contentBase64": base64.b64encode(content).decode("ascii"),
            }
            for path, content, _mode in files
        ]

        with tempfile.TemporaryDirectory(prefix="prune-sandbox-install-") as tmp:
            updated = installer.apply_manifest(
                manifest, root_prefix=tmp, chown_root=False
            )
            self.assertEqual(len(updated), 4)
            for path, content, expected_mode in files:
                dest = os.path.join(tmp, path.lstrip("/"))
                self.assertTrue(os.path.isfile(dest))
                with open(dest, "rb") as fh:
                    self.assertEqual(fh.read(), content)
                self.assertEqual(os.stat(dest).st_mode & 0o777, expected_mode)

            bad_hash = [dict(manifest[0], sha256="0" * 64), *manifest[1:]]
            with self.assertRaises(ValueError):
                installer.apply_manifest(bad_hash, root_prefix=tmp, chown_root=False)

            bad_target = [
                dict(manifest[0], targetPath="/etc/shadow"),
                *manifest[1:],
            ]
            with self.assertRaises(ValueError):
                installer.apply_manifest(bad_target, root_prefix=tmp, chown_root=False)

    def _create_sandbox(self) -> str:
        sandbox = tempfile.mkdtemp(prefix="prune-sandbox-", dir="/tmp")
        with open(os.path.join(sandbox, ".prune-test-sandbox"), "w", encoding="utf-8") as fh:
            fh.write("PRUNE_TEST_SANDBOX_V1\n")
        return sandbox

    def _cleanup_sandbox(self, sandbox: str) -> None:
        if sandbox.startswith("/tmp/prune-sandbox-"):
            import shutil

            shutil.rmtree(sandbox, ignore_errors=True)

    def test_probe_power_supply_usb_prefix_parity(self):
        sandbox = self._create_sandbox()
        try:
            usb_dir = os.path.join(sandbox, "sys/class/power_supply/ucsi_dcp")
            bat_dir = os.path.join(sandbox, "sys/class/power_supply/BAT0")
            os.makedirs(usb_dir, exist_ok=True)
            os.makedirs(bat_dir, exist_ok=True)
            with open(os.path.join(usb_dir, "type"), "w", encoding="utf-8") as fh:
                fh.write("USB_DCP\n")
            with open(os.path.join(usb_dir, "online"), "w", encoding="utf-8") as fh:
                fh.write("1\n")
            with open(os.path.join(bat_dir, "type"), "w", encoding="utf-8") as fh:
                fh.write("Battery\n")
            with open(os.path.join(bat_dir, "status"), "w", encoding="utf-8") as fh:
                fh.write("Discharging\n")
            with open(os.path.join(bat_dir, "capacity"), "w", encoding="utf-8") as fh:
                fh.write("15\n")

            with mock.patch.dict(os.environ, {"PRUNE_HELPER_TEST_SANDBOX": sandbox}):
                ac_online, lowest = core._probe_power_supply()
            self.assertTrue(ac_online)
            self.assertEqual(lowest, 15)
        finally:
            self._cleanup_sandbox(sandbox)

    def test_resolve_test_sandbox_validation_and_root_gate(self):
        sandbox = self._create_sandbox()
        other_dir = tempfile.mkdtemp(prefix="prune-other-", dir="/tmp")
        symlink_path = os.path.join("/tmp", f"prune-sandbox-link-{os.getpid()}")
        try:
            # Valid non-root sandbox
            with mock.patch.dict(os.environ, {"PRUNE_HELPER_TEST_SANDBOX": sandbox}):
                self.assertEqual(core._resolve_test_sandbox(), os.path.realpath(sandbox))

            # Strictly ignored when euid == 0
            with (
                mock.patch.dict(os.environ, {"PRUNE_HELPER_TEST_SANDBOX": sandbox}),
                mock.patch.object(core.os, "geteuid", return_value=0),
            ):
                self.assertIsNone(core._resolve_test_sandbox())

            # Outside /tmp/prune-sandbox-
            with open(os.path.join(other_dir, ".prune-test-sandbox"), "w", encoding="utf-8") as fh:
                fh.write("PRUNE_TEST_SANDBOX_V1\n")
            with mock.patch.dict(os.environ, {"PRUNE_HELPER_TEST_SANDBOX": other_dir}):
                self.assertIsNone(core._resolve_test_sandbox())

            # Symlink rejected
            os.symlink(sandbox, symlink_path)
            with mock.patch.dict(os.environ, {"PRUNE_HELPER_TEST_SANDBOX": symlink_path}):
                self.assertIsNone(core._resolve_test_sandbox())

            # Missing/wrong sentinel rejected
            with open(os.path.join(sandbox, ".prune-test-sandbox"), "w", encoding="utf-8") as fh:
                fh.write("WRONG_SENTINEL\n")
            with mock.patch.dict(os.environ, {"PRUNE_HELPER_TEST_SANDBOX": sandbox}):
                self.assertIsNone(core._resolve_test_sandbox())
        finally:
            if os.path.islink(symlink_path):
                os.unlink(symlink_path)
            import shutil

            shutil.rmtree(other_dir, ignore_errors=True)
            self._cleanup_sandbox(sandbox)

    def test_sandbox_overrides_all_paths_and_prepends_bin_for_non_root(self):
        sandbox = self._create_sandbox()
        try:
            # 1. COREDUMP_DIR
            cd_dir = os.path.join(sandbox, "var/lib/systemd/coredump")
            os.makedirs(cd_dir, exist_ok=True)
            with open(os.path.join(cd_dir, "core.99.zst"), "wb") as fh:
                fh.write(b"x")

            # 2. Locks (pacman db.lck, fwupd.lock, dpkg lock)
            os.makedirs(os.path.join(sandbox, "var/lib/pacman"), exist_ok=True)
            with open(os.path.join(sandbox, "var/lib/pacman/db.lck"), "w", encoding="utf-8") as fh:
                fh.write("1")
            os.makedirs(os.path.join(sandbox, "run"), exist_ok=True)
            with open(os.path.join(sandbox, "run/fwupd.lock"), "w", encoding="utf-8") as fh:
                fh.write("1")

            # 3. etc/snapper & etc/timeshift
            snap_subvol = os.path.join(sandbox, "snap-root")
            os.makedirs(snap_subvol, exist_ok=True)
            os.makedirs(os.path.join(sandbox, "etc/snapper/configs"), exist_ok=True)
            with open(os.path.join(sandbox, "etc/snapper/configs/root"), "w", encoding="utf-8") as fh:
                fh.write(f'SUBVOLUME="{snap_subvol}"\n')

            ts_backup = os.path.join(sandbox, "run/timeshift/backup")
            os.makedirs(ts_backup, exist_ok=True)
            os.makedirs(os.path.join(sandbox, "etc/timeshift"), exist_ok=True)
            with open(os.path.join(sandbox, "etc/timeshift/timeshift.json"), "w", encoding="utf-8") as fh:
                json.dump({"btrfs_mode": "false", "backup_device_uuid": "uuid-1"}, fh)

            # 4. proc/self/mountinfo
            os.makedirs(os.path.join(sandbox, "proc/self"), exist_ok=True)
            with open(os.path.join(sandbox, "proc/self/mountinfo"), "w", encoding="utf-8") as fh:
                fh.write("28 1 259:2 /@ /sandbox-btrfs rw,relatime - btrfs /dev/sda1 rw\n")

            # 5. $SANDBOX/bin prepended to PATH
            bin_dir = os.path.join(sandbox, "bin")
            os.makedirs(bin_dir, exist_ok=True)
            fake_pacman = os.path.join(bin_dir, "pacman")
            with open(fake_pacman, "w", encoding="utf-8") as fh:
                fh.write("#!/bin/sh\necho 'orphan-sandbox'\n")
            os.chmod(fake_pacman, 0o755)

            with mock.patch.dict(os.environ, {"PRUNE_HELPER_TEST_SANDBOX": sandbox}):
                cnt, digest, names = core._scan_coredump_dir()
                self.assertEqual(cnt, 1)
                self.assertEqual(names, ["core.99.zst"])
                clean_res = core._clean_coredumps_scoped({"expected_count": 1, "preview_digest": digest})
                self.assertEqual(clean_res["deletedCount"], 1)

                with self.assertRaises(core.HelperValidationError) as pac_lock:
                    core._check_package_lock("pkg_upgrade", {"manager": "pacman"})
                self.assertEqual(pac_lock.exception.code, "LockBusy")

                with self.assertRaises(core.HelperValidationError) as fw_lock:
                    core._check_package_lock("fwupd_update", {})
                self.assertEqual(fw_lock.exception.code, "LockBusy")

                self.assertEqual(core._resolve_snapper_subvolume("root"), snap_subvol)
                self.assertEqual(core._resolve_timeshift_target(), ts_backup)
                self.assertEqual(core._get_btrfs_mountpoints(), {"/sandbox-btrfs"})
                self.assertFalse(core.is_immutable_os())

                with open(os.path.join(sandbox, "run/ostree-booted"), "w", encoding="utf-8") as fh:
                    fh.write("")
                self.assertTrue(core.is_immutable_os())

                scrubbed = core._get_scrubbed_env()
                self.assertEqual(scrubbed["PATH"], f"{bin_dir}:{core.SCRUBBED_ENV['PATH']}")
                self.assertEqual(core._probe_live_orphans("pacman"), {"orphan-sandbox"})

                # When euid == 0, sandbox hook is completely ignored
                with mock.patch.object(core.os, "geteuid", return_value=0):
                    self.assertEqual(core._get_scrubbed_env()["PATH"], core.SCRUBBED_ENV["PATH"])
        finally:
            self._cleanup_sandbox(sandbox)

    def test_btrfs_space_guard_rejects_low_metadata_with_device_line(self):
        ten_gb = 10 * 1024**3
        stdout = "\n".join([
            "Overall:",
            f"    Free (estimated):\t\t{ten_gb}",
            "    Device unallocated:\t\t157286400",
            "Metadata,DUP: Size:1073741824, Used:1073741824",
            "   /dev/sda1\t2147483648",
            "",
        ])
        probe_res = subprocess.CompletedProcess(
            args=["btrfs"], returncode=0, stdout=stdout, stderr=""
        )
        with (
            mock.patch.object(core, "_check_package_lock"),
            mock.patch.object(core, "_check_power_gates"),
            mock.patch.object(core, "_resolve_snapper_subvolume", return_value="/"),
            mock.patch.object(core, "_get_available_bytes", return_value=ten_gb),
            mock.patch.object(core, "_which", return_value="/usr/bin/btrfs"),
            mock.patch.object(core, "_run_interruptible_probe", return_value=probe_res),
            self.assertRaises(core.HelperValidationError) as ctx,
        ):
            core.verify_preparing_gates(
                "snapshot_create_pre", {"tool": "snapper", "config": "root"}
            )
        self.assertEqual(ctx.exception.code, "LowSpace")

    def test_btrfs_space_guard_metadata_boundary_exact_vs_minus_one(self):
        ten_gb = 10 * 1024**3

        def run_gate(used_bytes: int) -> None:
            stdout = "\n".join([
                "Overall:",
                f"    Free (estimated):\t\t{ten_gb}",
                "    Device unallocated:\t\t157286400",
                f"Metadata,DUP: Size:1073741824, Used:{used_bytes}",
                "   /dev/sda1\t2147483648",
                "",
            ])
            probe_res = subprocess.CompletedProcess(
                args=["btrfs"], returncode=0, stdout=stdout, stderr=""
            )
            with (
                mock.patch.object(core, "_check_package_lock"),
                mock.patch.object(core, "_check_power_gates"),
                mock.patch.object(core, "_resolve_snapper_subvolume", return_value="/"),
                mock.patch.object(core, "_get_available_bytes", return_value=ten_gb),
                mock.patch.object(core, "_which", return_value="/usr/bin/btrfs"),
                mock.patch.object(core, "_run_interruptible_probe", return_value=probe_res),
            ):
                core.verify_preparing_gates(
                    "snapshot_create_pre", {"tool": "snapper", "config": "root"}
                )

        # 150 MB unallocated + 106 MB free (1073741824 - 962592768) == 256 MB exact -> pass
        run_gate(962592768)

        # 150 MB unallocated + (106 MB - 1 B) free == 256 MB - 1 B -> LowSpace
        with self.assertRaises(core.HelperValidationError) as ctx:
            run_gate(962592769)
        self.assertEqual(ctx.exception.code, "LowSpace")

    def test_get_btrfs_space_bytes_variants_and_errors(self):
        free_est = 12 * 1024**3
        unalloc = 157286400
        meta_size = 1073741824
        meta_used = 1000000000
        expected_meta = (meta_size - meta_used) + unalloc

        variants = [
            # (1) Multi-line with device line under Metadata,DUP:
            "\n".join([
                f"    Free (estimated):\t\t{free_est}",
                f"    Device unallocated:\t\t{unalloc}",
                f"Metadata,DUP: Size:{meta_size}, Used:{meta_used}",
                "   /dev/sda1\t2147483648",
                "   /dev/sdb1\t2147483648",
            ]),
            # (2) Metadata,single: at EOF with no device line
            "\n".join([
                f"    Free (estimated):\t\t{free_est}",
                f"    Device unallocated:\t\t{unalloc}",
                f"Metadata,single: Size:{meta_size}, Used:{meta_used}",
            ]),
            # (3) Metadata, before Device unallocated:
            "\n".join([
                f"Metadata,DUP: Size:{meta_size}, Used:{meta_used}",
                "   /dev/sda1\t2147483648",
                f"    Free (estimated):\t\t{free_est}",
                f"    Device unallocated:\t\t{unalloc}",
            ]),
        ]
        for stdout in variants:
            probe_res = subprocess.CompletedProcess(
                args=["btrfs"], returncode=0, stdout=stdout, stderr=""
            )
            with (
                mock.patch.object(core, "_which", return_value="/usr/bin/btrfs"),
                mock.patch.object(core, "_run_interruptible_probe", return_value=probe_res),
            ):
                self.assertEqual(
                    core._get_btrfs_space_bytes("/mnt"),
                    (free_est, expected_meta),
                )

        # (4) No Device unallocated: line -> unallocated defaults to 0
        no_unalloc_out = "\n".join([
            f"    Free (estimated):\t\t{free_est}",
            f"Metadata,DUP: Size:{meta_size}, Used:{meta_used}",
            "   /dev/sda1\t2147483648",
        ])
        with (
            mock.patch.object(core, "_which", return_value="/usr/bin/btrfs"),
            mock.patch.object(
                core,
                "_run_interruptible_probe",
                return_value=subprocess.CompletedProcess(
                    args=["btrfs"], returncode=0, stdout=no_unalloc_out, stderr=""
                ),
            ),
        ):
            self.assertEqual(
                core._get_btrfs_space_bytes("/mnt"),
                (free_est, meta_size - meta_used),
            )

        # Clamps negative (Used > Size) allocated metadata free to 0
        overused_out = "\n".join([
            f"    Free (estimated):\t\t{free_est}",
            f"    Device unallocated:\t\t{unalloc}",
            "Metadata,DUP: Size:1000, Used:2000",
            "   /dev/sda1\t2147483648",
        ])
        with (
            mock.patch.object(core, "_which", return_value="/usr/bin/btrfs"),
            mock.patch.object(
                core,
                "_run_interruptible_probe",
                return_value=subprocess.CompletedProcess(
                    args=["btrfs"], returncode=0, stdout=overused_out, stderr=""
                ),
            ),
        ):
            self.assertEqual(core._get_btrfs_space_bytes("/mnt"), (free_est, unalloc))

        # Missing btrfs binary, non-zero exit, missing fields -> None
        with mock.patch.object(core, "_which", return_value=None):
            self.assertIsNone(core._get_btrfs_space_bytes("/mnt"))

        with (
            mock.patch.object(core, "_which", return_value="/usr/bin/btrfs"),
            mock.patch.object(
                core,
                "_run_interruptible_probe",
                return_value=subprocess.CompletedProcess(
                    args=["btrfs"], returncode=1, stdout="", stderr="err"
                ),
            ),
        ):
            self.assertIsNone(core._get_btrfs_space_bytes("/mnt"))

        for bad_out in (
            f"    Free (estimated):\t\t{free_est}\n",
            f"Metadata,DUP: Size:{meta_size}, Used:{meta_used}\n",
        ):
            with (
                mock.patch.object(core, "_which", return_value="/usr/bin/btrfs"),
                mock.patch.object(
                    core,
                    "_run_interruptible_probe",
                    return_value=subprocess.CompletedProcess(
                        args=["btrfs"], returncode=0, stdout=bad_out, stderr=""
                    ),
                ),
            ):
                self.assertIsNone(core._get_btrfs_space_bytes("/mnt"))

        # Propagates Cancelled from _run_interruptible_probe
        with (
            mock.patch.object(core, "_which", return_value="/usr/bin/btrfs"),
            mock.patch.object(
                core,
                "_run_interruptible_probe",
                side_effect=core.HelperValidationError("Cancelled", "cancelled"),
            ),
            self.assertRaises(core.HelperValidationError) as cancel_ctx,
        ):
            core._get_btrfs_space_bytes("/mnt")
        self.assertEqual(cancel_ctx.exception.code, "Cancelled")

    def test_snapper_config_re_rejects_traversal_and_leading_dot_or_dash(self):
        with mock.patch.object(core, "is_immutable_os", return_value=False):
            for valid_cfg in ("root", "home", "_cfg", "my.cfg-1", "a" * 32):
                argv, _ = core.validate_and_build_argv(
                    "session",
                    "snapshot_create_pre",
                    {"tool": "snapper", "config": valid_cfg, "job_id": "job_1234"},
                )
                self.assertEqual(argv[2], valid_cfg)

            for bad_cfg in (".", "..", ".hidden", "-dash", "", "a" * 33, "a/b"):
                with self.assertRaises(core.HelperValidationError) as ctx:
                    core.validate_and_build_argv(
                        "session",
                        "snapshot_create_pre",
                        {"tool": "snapper", "config": bad_cfg, "job_id": "job_1234"},
                    )
                self.assertEqual(ctx.exception.code, "ValidationError")

    def _make_fake_proc(self, returncode: int = 0) -> mock.MagicMock:
        proc = mock.MagicMock()
        proc.pid = 999999
        proc.poll.return_value = None
        proc.returncode = returncode
        proc.wait.return_value = returncode
        proc.stdout = mock.MagicMock()
        proc.stderr = mock.MagicMock()
        return proc

    def test_cancel_and_stop_event_during_popen_and_preparing_gates(self):
        # 1. cancel arriving during subprocess.Popen in _run_subcommand_multiplexed
        stop_event = threading.Event()
        state = core._ActiveChildState(stop_event=stop_event)
        fake_proc = self._make_fake_proc()
        fake_proc.stdout = None
        fake_proc.stderr = None
        frames: list[dict] = []

        def popen_with_cancel(*_args, **_kwargs):
            ok, deferred = state.request_cancel("req_race_1")
            self.assertTrue(ok)
            self.assertFalse(deferred)
            return fake_proc

        with (
            mock.patch.object(core, "emit", side_effect=frames.append),
            mock.patch.object(core, "verify_preparing_gates"),
            mock.patch.object(core.subprocess, "Popen", side_effect=popen_with_cancel),
            mock.patch.object(core._ActiveChildState, "_terminate_proc_group") as term_mock,
        ):
            core._run_subcommand_multiplexed(
                "req_race_1",
                "journal_vacuum",
                {"retention": "7d"},
                ["journalctl", "--vacuum-time=7d"],
                False,
                state,
                stop_event=stop_event,
            )

        term_mock.assert_called_once_with(fake_proc)
        fake_proc.wait.assert_called_once()
        self.assertIsNone(state.proc)
        self.assertIsNone(state.req_id)
        self.assertFalse(state.commit_guarded)
        self.assertEqual(frames[-1]["type"], "error")
        self.assertEqual(frames[-1]["code"], "Cancelled")

        # 2. cancel arriving during subprocess.Popen in _run_interruptible_probe
        probe_state = core._ActiveChildState()
        probe_state.req_id = "req_probe"
        probe_proc = self._make_fake_proc()

        def probe_popen_cancel(*_args, **_kwargs):
            probe_state.request_cancel("req_probe")
            return probe_proc

        with (
            mock.patch.object(core.subprocess, "Popen", side_effect=probe_popen_cancel),
            mock.patch.object(core._ActiveChildState, "_terminate_proc_group") as term_probe,
            self.assertRaises(core.HelperValidationError) as probe_err,
        ):
            core._run_interruptible_probe(["btrfs", "filesystem", "usage", "/"], probe_state)
        self.assertEqual(probe_err.exception.code, "Cancelled")
        term_probe.assert_called_once_with(probe_proc)
        probe_proc.stdout.close.assert_called_once()
        probe_proc.stderr.close.assert_called_once()
        probe_proc.wait.assert_called_once()
        self.assertIsNone(probe_state.proc)

        # 3. stop_event set before preparing aborts before emitting preparing
        pre_stop = threading.Event()
        pre_stop.set()
        pre_state = core._ActiveChildState(stop_event=pre_stop)
        pre_frames: list[dict] = []
        with mock.patch.object(core, "emit", side_effect=pre_frames.append):
            core._run_subcommand_multiplexed(
                "req_pre_stop",
                "journal_vacuum",
                {"retention": "7d"},
                ["journalctl", "--vacuum-time=7d"],
                False,
                pre_state,
            )
        self.assertEqual(len(pre_frames), 1)
        self.assertEqual(pre_frames[0]["type"], "error")
        self.assertEqual(pre_frames[0]["code"], "Cancelled")

        # 4. stop_event set during verify_preparing_gates aborts before commit_guarded or Popen
        gate_stop = threading.Event()
        gate_state = core._ActiveChildState(stop_event=gate_stop)
        gate_frames: list[dict] = []

        def trip_stop(*_args, **_kwargs):
            gate_stop.set()

        with (
            mock.patch.object(core, "emit", side_effect=gate_frames.append),
            mock.patch.object(core, "verify_preparing_gates", side_effect=trip_stop),
            mock.patch.object(core.subprocess, "Popen") as popen_mock,
        ):
            core._run_subcommand_multiplexed(
                "req_gate_stop",
                "pkg_upgrade",
                {"manager": "pacman"},
                ["pacman", "-Syu", "--noconfirm"],
                True,
                gate_state,
            )
        popen_mock.assert_not_called()
        self.assertEqual(gate_frames[-1]["type"], "error")
        self.assertEqual(gate_frames[-1]["code"], "Cancelled")
        self.assertFalse(gate_state.commit_guarded)
        self.assertIsNone(gate_state.req_id)

        # 5. stop_event set during Popen for non-guarded aborts, but guarded preserves commit
        nonguarded_stop = threading.Event()
        nonguarded_state = core._ActiveChildState(stop_event=nonguarded_stop)
        ng_proc = self._make_fake_proc()
        ng_frames: list[dict] = []

        def ng_popen(*_args, **_kwargs):
            nonguarded_stop.set()
            return ng_proc

        with (
            mock.patch.object(core, "emit", side_effect=ng_frames.append),
            mock.patch.object(core, "verify_preparing_gates"),
            mock.patch.object(core.subprocess, "Popen", side_effect=ng_popen),
            mock.patch.object(core._ActiveChildState, "_terminate_proc_group") as ng_term,
        ):
            core._run_subcommand_multiplexed(
                "req_ng_stop",
                "journal_vacuum",
                {"retention": "7d"},
                ["journalctl", "--vacuum-time=7d"],
                False,
                nonguarded_state,
            )
        ng_term.assert_called_once_with(ng_proc)
        self.assertEqual(ng_frames[-1]["code"], "Cancelled")

        guarded_stop = threading.Event()
        guarded_state = core._ActiveChildState(stop_event=guarded_stop)
        g_proc = self._make_fake_proc(returncode=0)
        g_proc.stdout = None
        g_proc.stderr = None
        g_frames: list[dict] = []

        def g_popen(*_args, **_kwargs):
            guarded_stop.set()
            self.assertFalse(guarded_state.kill_group())
            return g_proc

        with (
            mock.patch.object(core, "emit", side_effect=g_frames.append),
            mock.patch.object(core, "verify_preparing_gates"),
            mock.patch.object(core.subprocess, "Popen", side_effect=g_popen),
            mock.patch.object(core._ActiveChildState, "_terminate_proc_group") as g_term,
        ):
            core._run_subcommand_multiplexed(
                "req_g_stop",
                "pkg_upgrade",
                {"manager": "pacman"},
                ["pacman", "-Syu", "--noconfirm"],
                True,
                guarded_state,
            )
        g_term.assert_not_called()
        phases = [f for f in g_frames if f.get("type") == "phase"]
        self.assertEqual(
            [(p["phase"], p["cancel_mode"]) for p in phases],
            [
                ("preparing", "immediate"),
                ("committing", "commit-guarded"),
                ("verifying", "immediate"),
            ],
        )
        self.assertEqual(g_frames[-1]["type"], "result")
        self.assertTrue(g_frames[-1]["ok"])

    def test_spawn_oserror_maps_to_command_failed_and_cleans_state(self):
        state = core._ActiveChildState()
        frames: list[dict] = []
        with (
            mock.patch.object(core, "emit", side_effect=frames.append),
            mock.patch.object(core, "verify_preparing_gates"),
            mock.patch.object(
                core.subprocess,
                "Popen",
                side_effect=FileNotFoundError("missing binary"),
            ),
        ):
            core._run_subcommand_multiplexed(
                "req_missing",
                "journal_vacuum",
                {"retention": "7d"},
                ["nonexistent-bin"],
                False,
                state,
            )
        self.assertIsNone(state.proc)
        self.assertIsNone(state.req_id)
        self.assertFalse(state.commit_guarded)
        self.assertEqual(frames[-1]["type"], "error")
        self.assertEqual(frames[-1]["code"], "CommandFailed")

        # _terminate_proc_group returns early without killpg if proc already exited
        exited_proc = self._make_fake_proc(returncode=0)
        exited_proc.poll.return_value = 0
        with mock.patch.object(core.os, "killpg") as killpg_mock:
            core._ActiveChildState._terminate_proc_group(exited_proc)
        killpg_mock.assert_not_called()

        # coredump_clean aborts cleanly when stop_event triggers during verify_preparing_gates
        cd_stop = threading.Event()
        cd_state = core._ActiveChildState(stop_event=cd_stop)
        cd_frames: list[dict] = []
        with (
            mock.patch.object(core, "emit", side_effect=cd_frames.append),
            mock.patch.object(
                core, "verify_preparing_gates", side_effect=lambda *_a, **_k: cd_stop.set()
            ),
            mock.patch.object(core, "_clean_coredumps_scoped") as clean_mock,
        ):
            core._run_subcommand_multiplexed(
                "req_cd_stop",
                "coredump_clean",
                {"expected_count": 0},
                None,
                False,
                cd_state,
            )
        clean_mock.assert_not_called()
        self.assertEqual(cd_frames[-1]["code"], "Cancelled")
        self.assertIsNone(cd_state.req_id)

    def test_sigterm_and_eof_commit_guard_and_queue_drain_in_sandbox(self):
        import signal
        import time

        sandbox = self._create_sandbox()
        helper_proc = None
        try:
            bin_dir = os.path.join(sandbox, "bin")
            os.makedirs(bin_dir, exist_ok=True)
            started_flag = os.path.join(sandbox, "started")
            release_flag = os.path.join(sandbox, "release")
            ran_second_flag = os.path.join(sandbox, "ran_second")

            pacman_shim = os.path.join(bin_dir, "pacman")
            with open(pacman_shim, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "import os, sys, time\n"
                    "if sys.argv[1:] == ['-Qdtq']:\n"
                    "    print('orphan-a')\n"
                    "    raise SystemExit(0)\n"
                    f"with open({started_flag!r}, 'w', encoding='utf-8') as f:\n"
                    "    f.write('1')\n"
                    "print('COMMIT_STARTED', flush=True)\n"
                    "deadline = time.monotonic() + 5.0\n"
                    f"while not os.path.exists({release_flag!r}) and time.monotonic() < deadline:\n"
                    "    time.sleep(0.02)\n"
                    "print('COMMIT_DONE', flush=True)\n"
                )
            os.chmod(pacman_shim, 0o755)

            journal_shim = os.path.join(bin_dir, "journalctl")
            with open(journal_shim, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    f"with open({ran_second_flag!r}, 'w', encoding='utf-8') as f:\n"
                    "    f.write('1')\n"
                )
            os.chmod(journal_shim, 0o755)

            helper_env = dict(os.environ)
            helper_env["PRUNE_HELPER_TEST_SANDBOX"] = sandbox
            helper_proc = subprocess.Popen(
                [
                    sys.executable,
                    "-u",
                    "-c",
                    f"import sys; sys.path.insert(0, {os.path.dirname(os.path.abspath(__file__))!r}); import prune_helper_core as c; c.main('session')",
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=helper_env,
            )
            assert helper_proc.stdin and helper_proc.stdout
            ready = json.loads(helper_proc.stdout.readline())
            self.assertEqual(ready["type"], "ready")

            # Queue commit-guarded request + queued second request, then close stdin (EOF) once guarded starts
            helper_proc.stdin.write(
                json.dumps(
                    {
                        "id": "req_guarded",
                        "action": "pkg_remove_orphans",
                        "params": {"manager": "pacman", "expected_packages": ["orphan-a"]},
                    }
                )
                + "\n"
            )
            helper_proc.stdin.write(
                json.dumps(
                    {
                        "id": "req_queued_2",
                        "action": "journal_vacuum",
                        "params": {"retention": "7d"},
                    }
                )
                + "\n"
            )
            helper_proc.stdin.flush()

            deadline = time.monotonic() + 3.0
            while not os.path.exists(started_flag) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(os.path.exists(started_flag))

            # Send SIGTERM and EOF while commit_guarded is active
            helper_proc.send_signal(signal.SIGTERM)
            helper_proc.stdin.close()
            time.sleep(0.1)
            self.assertIsNone(helper_proc.poll())

            with open(release_flag, "w", encoding="utf-8") as fh:
                fh.write("go\n")

            out_frames = [json.loads(line) for line in helper_proc.stdout.readlines() if line.strip()]
            self.assertEqual(helper_proc.wait(timeout=3), 0)
            res_frames = [f for f in out_frames if f.get("id") == "req_guarded" and f.get("type") == "result"]
            self.assertEqual(len(res_frames), 1)
            self.assertTrue(res_frames[0]["ok"])
            verify_frames = [
                f for f in out_frames if f.get("id") == "req_guarded" and f.get("phase") == "verifying"
            ]
            self.assertEqual(verify_frames[0]["cancel_mode"], "immediate")
            # Second queued request must NOT execute after stop_event was set
            self.assertFalse(os.path.exists(ran_second_flag))
            self.assertFalse(any(f.get("id") == "req_queued_2" for f in out_frames))
        finally:
            if helper_proc is not None:
                if helper_proc.poll() is None:
                    helper_proc.kill()
                    helper_proc.wait(timeout=2)
                for pipe in (helper_proc.stdin, helper_proc.stdout, helper_proc.stderr):
                    if pipe:
                        try:
                            pipe.close()
                        except Exception:
                            pass
            self._cleanup_sandbox(sandbox)

    def test_cancel_queued_request_in_subprocess(self):
        import time

        sandbox = self._create_sandbox()
        helper_proc = None
        try:
            bin_dir = os.path.join(sandbox, "bin")
            os.makedirs(bin_dir, exist_ok=True)
            started_flag = os.path.join(sandbox, "started_1")
            release_flag = os.path.join(sandbox, "release_1")
            ran_second_flag = os.path.join(sandbox, "ran_2")

            journal_shim = os.path.join(bin_dir, "journalctl")
            with open(journal_shim, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "import os, sys, time\n"
                    "if '--vacuum-time=14d' in sys.argv:\n"
                    f"    with open({ran_second_flag!r}, 'w', encoding='utf-8') as f:\n"
                    "        f.write('1')\n"
                    "    raise SystemExit(0)\n"
                    f"with open({started_flag!r}, 'w', encoding='utf-8') as f:\n"
                    "    f.write('1')\n"
                    "deadline = time.monotonic() + 5.0\n"
                    f"while not os.path.exists({release_flag!r}) and time.monotonic() < deadline:\n"
                    "    time.sleep(0.02)\n"
                    "print('DONE_1', flush=True)\n"
                )
            os.chmod(journal_shim, 0o755)

            helper_env = dict(os.environ)
            helper_env["PRUNE_HELPER_TEST_SANDBOX"] = sandbox
            helper_proc = subprocess.Popen(
                [
                    sys.executable,
                    "-u",
                    "-c",
                    f"import sys; sys.path.insert(0, {os.path.dirname(os.path.abspath(__file__))!r}); import prune_helper_core as c; c.main('session')",
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
                env=helper_env,
            )
            assert helper_proc.stdin and helper_proc.stdout
            stdout_buf = bytearray()

            def read_frame(timeout_sec: float = 2.0) -> dict:
                import select

                deadline_ts = time.monotonic() + timeout_sec
                while True:
                    nl = stdout_buf.find(b"\n")
                    if nl != -1:
                        raw = bytes(stdout_buf[: nl + 1])
                        del stdout_buf[: nl + 1]
                        return json.loads(raw.decode("utf-8"))
                    remaining = deadline_ts - time.monotonic()
                    if remaining <= 0:
                        self.fail("Timed out waiting for helper frame")
                    ready_fds, _, _ = select.select(
                        [helper_proc.stdout], [], [], remaining
                    )
                    if not ready_fds:
                        self.fail("Timed out waiting for helper frame")
                    chunk = os.read(helper_proc.stdout.fileno(), 4096)
                    if not chunk:
                        self.fail("Helper stdout closed unexpectedly")
                    stdout_buf.extend(chunk)

            def send_frame(payload: dict) -> None:
                helper_proc.stdin.write(
                    (json.dumps(payload) + "\n").encode("utf-8")
                )
                helper_proc.stdin.flush()

            ready = read_frame()
            self.assertEqual(ready["type"], "ready")

            send_frame(
                {
                    "id": "req_1",
                    "action": "journal_vacuum",
                    "params": {"retention": "7d"},
                }
            )

            deadline = time.monotonic() + 3.0
            while not os.path.exists(started_flag) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(os.path.exists(started_flag))

            send_frame(
                {
                    "id": "req_2",
                    "action": "journal_vacuum",
                    "params": {"retention": "14d"},
                }
            )
            send_frame(
                {
                    "id": "req_cancel_2",
                    "action": "cancel",
                    "target_id": "req_2",
                }
            )

            cancel_ack = None
            req2_err = None
            while cancel_ack is None or req2_err is None:
                frame = read_frame(timeout_sec=2.0)
                if frame.get("id") == "req_cancel_2" and frame.get("type") == "result":
                    cancel_ack = frame
                elif frame.get("id") == "req_2" and frame.get("type") == "error":
                    req2_err = frame
            self.assertTrue(cancel_ack["data"]["cancelled"])
            self.assertEqual(req2_err["code"], "Cancelled")

            with open(release_flag, "w", encoding="utf-8") as fh:
                fh.write("go\n")

            req1_res = None
            while req1_res is None:
                frame = read_frame(timeout_sec=3.0)
                if frame.get("id") == "req_1" and frame.get("type") == "result":
                    req1_res = frame
            self.assertTrue(req1_res["ok"])

            send_frame({"id": "req_shut", "action": "shutdown"})
            self.assertEqual(helper_proc.wait(timeout=3), 0)
            self.assertFalse(os.path.exists(ran_second_flag))
        finally:
            if helper_proc is not None:
                if helper_proc.poll() is None:
                    helper_proc.kill()
                    helper_proc.wait(timeout=2)
                for pipe in (helper_proc.stdin, helper_proc.stdout, helper_proc.stderr):
                    if pipe:
                        try:
                            pipe.close()
                        except Exception:
                            pass
            self._cleanup_sandbox(sandbox)

    def test_in_process_cancel_during_validate_and_build_argv(self):
        r_fd, w_fd = os.pipe()
        w_closed = False
        r_buf = os.fdopen(r_fd, "rb")
        fake_stdin = mock.MagicMock()
        fake_stdin.buffer = r_buf

        frames: list[dict] = []
        cancel_acked = threading.Event()

        def record_emit(frame: dict) -> None:
            frames.append(frame)
            if frame.get("id") == "req_cancel" and frame.get("type") == "result":
                cancel_acked.set()

        def validate_with_cancel(mode: str, action: str, params: dict):
            os.write(
                w_fd,
                (
                    json.dumps(
                        {
                            "id": "req_cancel",
                            "action": "cancel",
                            "target_id": "req_val_race",
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
            )
            self.assertTrue(cancel_acked.wait(timeout=2.0))
            return ["journalctl", "--vacuum-time=7d"], False

        try:
            os.write(
                w_fd,
                (
                    json.dumps(
                        {
                            "id": "req_val_race",
                            "action": "journal_vacuum",
                            "params": {"retention": "7d"},
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
            )

            def emit_and_close_on_done(frame: dict) -> None:
                nonlocal w_closed
                record_emit(frame)
                if frame.get("id") == "req_val_race" and frame.get("type") == "error":
                    if not w_closed:
                        os.close(w_fd)
                        w_closed = True

            with (
                mock.patch.object(core.sys, "stdin", fake_stdin),
                mock.patch.object(core, "install_pdeathsig"),
                mock.patch.object(core.signal, "signal"),
                mock.patch.object(core, "emit", side_effect=emit_and_close_on_done),
                mock.patch.object(
                    core, "validate_and_build_argv", side_effect=validate_with_cancel
                ),
                mock.patch.object(core.subprocess, "Popen") as popen_mock,
            ):
                rc = core.main("session")
            self.assertEqual(rc, 0)
            popen_mock.assert_not_called()
            cancel_res = [
                f for f in frames if f.get("id") == "req_cancel" and f.get("type") == "result"
            ]
            self.assertEqual(len(cancel_res), 1)
            self.assertTrue(cancel_res[0]["data"]["cancelled"])
            val_errs = [
                f for f in frames if f.get("id") == "req_val_race" and f.get("type") == "error"
            ]
            self.assertEqual(len(val_errs), 1)
            self.assertEqual(val_errs[0]["code"], "Cancelled")
        finally:
            if not w_closed:
                os.close(w_fd)
            r_buf.close()

    def test_active_child_state_and_multiplexed_pre_cancel(self):
        orig_stop = threading.Event()
        req_stop = threading.Event()
        state = core._ActiveChildState(stop_event=orig_stop)

        prev = state.begin_request("req_a", req_stop)
        self.assertIs(prev, orig_stop)
        self.assertEqual(state.req_id, "req_a")
        self.assertFalse(state.cancelled)
        self.assertFalse(state.is_aborted("req_a", req_stop))

        cancelled_now, deferred = state.request_cancel("req_a")
        self.assertTrue(cancelled_now)
        self.assertFalse(deferred)
        self.assertIn("req_a", state.cancelled_ids)
        self.assertTrue(state.is_aborted("req_a", req_stop))

        frames: list[dict] = []
        with (
            mock.patch.object(core, "emit", side_effect=frames.append),
            mock.patch.object(core.subprocess, "Popen") as popen_mock,
        ):
            core._run_subcommand_multiplexed(
                "req_a",
                "journal_vacuum",
                {"retention": "7d"},
                ["journalctl", "--vacuum-time=7d"],
                False,
                state,
                stop_event=req_stop,
            )
        popen_mock.assert_not_called()
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0]["type"], "error")
        self.assertEqual(frames[0]["code"], "Cancelled")
        self.assertIsNone(state.req_id)
        self.assertFalse(state.cancelled)
        self.assertNotIn("req_a", state.cancelled_ids)

        state.finish_request("req_a", orig_stop)
        self.assertIs(state.stop_event, orig_stop)

    def test_unknown_target_id_and_validation_error_race(self):
        state = core._ActiveChildState()
        state.begin_request("req_active")
        cancelled_now, deferred = state.request_cancel("req_unknown")
        self.assertFalse(cancelled_now)
        self.assertFalse(deferred)
        self.assertNotIn("req_unknown", state.cancelled_ids)
        self.assertFalse(state.cancelled)
        self.assertEqual(state.req_id, "req_active")
        state.finish_request("req_active")
        self.assertIsNone(state.req_id)

        r_fd, w_fd = os.pipe()
        w_closed = False
        r_buf = os.fdopen(r_fd, "rb")
        fake_stdin = mock.MagicMock()
        fake_stdin.buffer = r_buf
        frames: list[dict] = []
        created_states: list[core._ActiveChildState] = []
        orig_cls = core._ActiveChildState

        def capture_state(*args, **kwargs):
            inst = orig_cls(*args, **kwargs)
            created_states.append(inst)
            return inst

        def emit_check(frame: dict) -> None:
            nonlocal w_closed
            frames.append(frame)
            if frame.get("id") == "req_bad_val" and frame.get("type") == "error":
                self.assertIsNone(created_states[0].req_id)
                self.assertNotIn("req_bad_val", created_states[0].cancelled_ids)
                os.write(
                    w_fd,
                    (
                        json.dumps(
                            {
                                "id": "req_cancel_after",
                                "action": "cancel",
                                "target_id": "req_bad_val",
                            }
                        )
                        + "\n"
                    ).encode("utf-8"),
                )
            elif frame.get("id") == "req_cancel_after" and frame.get("type") == "result":
                if not w_closed:
                    os.close(w_fd)
                    w_closed = True

        try:
            os.write(
                w_fd,
                (
                    json.dumps(
                        {
                            "id": "req_bad_val",
                            "action": "journal_vacuum",
                            "params": {"retention": "bad"},
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
            )
            with (
                mock.patch.object(core, "_ActiveChildState", side_effect=capture_state),
                mock.patch.object(core.sys, "stdin", fake_stdin),
                mock.patch.object(core, "install_pdeathsig"),
                mock.patch.object(core.signal, "signal"),
                mock.patch.object(core, "emit", side_effect=emit_check),
            ):
                rc = core.main("session")
            self.assertEqual(rc, 0)
            val_err = [f for f in frames if f.get("id") == "req_bad_val"]
            self.assertEqual(val_err[0]["code"], "ValidationError")
            cancel_res = [f for f in frames if f.get("id") == "req_cancel_after"]
            self.assertFalse(cancel_res[0]["data"]["cancelled"])
            self.assertEqual(created_states[0].cancelled_ids, set())
        finally:
            if not w_closed:
                os.close(w_fd)
            r_buf.close()


if __name__ == "__main__":
    unittest.main()
