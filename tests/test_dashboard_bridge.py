from __future__ import annotations

import io
import json
from contextlib import nullcontext
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import ANY, Mock, patch

from minecraft_server_creator.catalog import InstallPlan, NoCompatibleVersionError

from minecraft_server_creator.dashboard_bridge import DashboardBridge, DashboardBridgeError, PROTOCOL_VERSION


class DashboardBridgeTests(unittest.TestCase):
    def test_hello_reports_protocol_and_no_listening_port_capability(self):
        result = DashboardBridge().handle("bridge.hello", {})
        self.assertEqual(result["protocol_version"], PROTOCOL_VERSION)
        self.assertIn("server-control", result["capabilities"])

    def test_file_mutations_require_a_known_inactive_systemd_unit(self):
        bridge = DashboardBridge()
        profile = object()
        with patch.object(bridge, "_unit_state", return_value={"unit_found": True, "active_state": "deactivating", "state": "stopping"}):
            with self.assertRaisesRegex(DashboardBridgeError, "sicher gestoppt"):
                bridge._require_stopped(profile, "Datei bearbeiten")
        with patch.object(bridge, "_unit_state", return_value={"unit_found": False, "active_state": "inactive", "state": "stopped"}):
            with self.assertRaisesRegex(DashboardBridgeError, "sicher gestoppt"):
                bridge._require_stopped(profile, "Datei bearbeiten")
        with patch.object(bridge, "_unit_state", return_value={"unit_found": True, "active_state": "inactive", "state": "stopped"}):
            bridge._require_stopped(profile, "Datei bearbeiten")

    def test_backup_and_version_routes_require_confirmation(self):
        bridge = DashboardBridge()
        with self.assertRaisesRegex(DashboardBridgeError, "ausdrückliche Bestätigung"):
            bridge.handle("server.backup", {})
        with self.assertRaisesRegex(DashboardBridgeError, "ausdrückliche Bestätigung"):
            bridge.handle("server.version.update", {"minecraft_version": "1.21.1"})
        with self.assertRaisesRegex(DashboardBridgeError, "ausdrückliche Bestätigung"):
            bridge.handle("geyser.config.update_yaml", {"content": "bedrock: {}"})

    def test_memory_setting_route_validates_and_saves_both_heap_limits(self):
        profile = SimpleNamespace(slug="home")
        manager = Mock()
        manager.set_memory_limits.return_value = SimpleNamespace(memory_mb=7168, effective_memory_min_mb=1536)
        bridge = DashboardBridge(manager=manager)
        with patch.object(bridge, "_profile", return_value=profile), patch.object(bridge, "_require_stopped") as stopped, patch(
            "minecraft_server_creator.dashboard_bridge.mod_update_lock", return_value=nullcontext()
        ):
            with self.assertRaisesRegex(DashboardBridgeError, "ganzzahlige MB-Werte"):
                bridge.handle("settings.memory.set", {"min_mb": True, "max_mb": 7168})
            result = bridge.handle("settings.memory.set", {"min_mb": 1536, "max_mb": 7168})
        self.assertEqual(result, {"memory_min_mb": 1536, "memory_mb": 7168, "restart_required": True})
        self.assertEqual(stopped.call_count, 2)
        manager.set_memory_limits.assert_called_once_with("home", 1536, 7168)

    def test_zgc_setting_route_requires_boolean_and_saves_while_stopped(self):
        profile = SimpleNamespace(slug="home")
        manager = Mock()
        manager.set_zgc_enabled.return_value = SimpleNamespace(use_zgc=True, effective_memory_min_mb=2048)
        bridge = DashboardBridge(manager=manager)
        with patch.object(bridge, "_profile", return_value=profile), patch.object(bridge, "_require_stopped") as stopped, patch(
            "minecraft_server_creator.dashboard_bridge.mod_update_lock", return_value=nullcontext()
        ):
            with self.assertRaisesRegex(DashboardBridgeError, "ausdrücklich an oder aus"):
                bridge.handle("settings.zgc.set", {"enabled": "true"})
            result = bridge.handle("settings.zgc.set", {"enabled": True})
        self.assertEqual(result, {"use_zgc": True, "memory_min_mb": 2048, "restart_required": True})
        self.assertEqual(stopped.call_count, 2)
        manager.set_zgc_enabled.assert_called_once_with("home", True)

    def test_library_update_route_requires_confirmation_and_only_accepts_mods_or_datapacks(self):
        bridge = DashboardBridge()
        with self.assertRaisesRegex(DashboardBridgeError, "ausdrückliche Bestätigung"):
            bridge.handle("library.update", {"source": "modrinth", "kind": "mod"})
        with patch.object(bridge, "_profile", return_value=object()):
            with self.assertRaisesRegex(DashboardBridgeError, "nur für Mods und Datapacks"):
                bridge.handle(
                    "library.update",
                    {
                        "confirmed": True,
                        "source": "modrinth",
                        "kind": "plugin",
                        "project_id": "example",
                        "path": "plugins/example.jar",
                    },
                )

    def test_library_install_stages_prerelease_until_bound_confirmation(self):
        with tempfile.TemporaryDirectory() as temp:
            server_dir = Path(temp) / "server"
            server_dir.mkdir()
            profile = SimpleNamespace(
                slug="demo",
                server_dir=str(server_dir),
                minecraft_version="1.21.1",
            )
            plan = InstallPlan(
                "modrinth", "mod", "project-1", "example", "Example", "https://modrinth.com/mod/example",
                "example.jar", "2.0-beta", "https://cdn.modrinth.com/data/example/example.jar",
                "a" * 128, "sha512", (), "1.21.1", "beta",
            )
            catalog = Mock()
            catalog.prepare_install.side_effect = [NoCompatibleVersionError("no stable"), plan]
            installed_path = server_dir / "mods" / "example.jar"
            catalog.install.return_value = installed_path
            bridge = DashboardBridge(manager=object(), catalog=catalog)
            request = {"confirmed": True, "kind": "mod", "project_id": "project-1"}

            with patch.object(bridge, "_profile", return_value=profile), patch.object(bridge, "_require_stopped"), patch(
                "minecraft_server_creator.dashboard_bridge.mod_update_lock", return_value=nullcontext()
            ):
                preview = bridge.handle("library.install", request)
                self.assertTrue(preview["confirmation_required"])
                self.assertEqual(preview["release_channel"], "beta")
                catalog.install.assert_not_called()

                result = bridge.handle("library.install", {
                    **request,
                    "prerelease_token": preview["prerelease_token"],
                    "release_channel": "beta",
                })
                self.assertEqual(result["release_channel"], "beta")
                self.assertEqual(result["path"], "mods/example.jar")
                catalog.install.assert_called_once_with(
                    plan,
                    profile,
                    allow_beta=True,
                    allow_alpha=False,
                    progress=ANY,
                )
                with self.assertRaisesRegex(DashboardBridgeError, "abgelaufen oder wurde bereits verwendet"):
                    bridge.handle("library.install", {
                        **request,
                        "prerelease_token": preview["prerelease_token"],
                        "release_channel": "beta",
                    })

    def test_mod_update_does_not_apply_beta_plan_before_confirmation(self):
        with tempfile.TemporaryDirectory() as temp:
            server_dir = Path(temp) / "server"
            server_dir.mkdir()
            profile = SimpleNamespace(
                slug="demo",
                server_dir=str(server_dir),
                minecraft_version="1.21.1",
            )
            record = {
                "source": "modrinth", "kind": "mod", "project_id": "mod-1",
                "path": "mods/example-old.jar", "file_version": "1.0",
            }
            plan = InstallPlan(
                "modrinth", "mod", "mod-1", "example", "Example Mod", "https://modrinth.com/mod/example",
                "example-new.jar", "2.0-beta", "https://cdn.modrinth.com/data/example/example.jar",
                "c" * 128, "sha512", (), "1.21.1", "beta",
            )
            candidate = SimpleNamespace(plan=plan, record=record, new_path="mods/example-new.jar")
            prepared = SimpleNamespace(mod_records=[record], candidates=[candidate], skipped=[])
            report = SimpleNamespace(
                outcomes=[SimpleNamespace(status="aktualisiert", detail=None)],
                backup_dir="backups/txn", transaction_id="txn", fatal_error=None,
            )
            updater = SimpleNamespace(prepare=Mock(return_value=prepared), apply=Mock(return_value=report))
            catalog = Mock()
            catalog.installed.return_value = [record]
            bridge = DashboardBridge(manager=object(), catalog=catalog)
            request = {
                "confirmed": True, "source": "modrinth", "kind": "mod", "project_id": "mod-1",
                "path": "mods/example-old.jar",
            }
            with patch.object(bridge, "_profile", return_value=profile), patch.object(bridge, "_require_stopped"), patch(
                "minecraft_server_creator.dashboard_bridge.SafeModUpdater", return_value=updater
            ), patch("minecraft_server_creator.dashboard_bridge.mod_update_lock", return_value=nullcontext()):
                preview = bridge.handle("library.update", request)
                self.assertTrue(preview["confirmation_required"])
                self.assertEqual(preview["release_channel"], "beta")
                updater.apply.assert_not_called()

                result = bridge.handle("library.update", {
                    **request,
                    "prerelease_token": preview["prerelease_token"],
                    "release_channel": "beta",
                })
                self.assertTrue(result["updated"])
                self.assertEqual(result["release_channel"], "beta")
                updater.apply.assert_called_once_with(
                    profile,
                    prepared,
                    require_stopped=True,
                    progress=ANY,
                )

    def test_datapack_update_requires_explicit_prerelease_confirmation(self):
        with tempfile.TemporaryDirectory() as temp:
            server_dir = Path(temp) / "server"
            server_dir.mkdir()
            profile = SimpleNamespace(
                slug="demo",
                server_dir=str(server_dir),
                minecraft_version="1.21.1",
            )
            plan = InstallPlan(
                "modrinth", "datapack", "pack-1", "example-pack", "Example Pack",
                "https://modrinth.com/datapack/example-pack", "pack.zip", "3.0-alpha",
                "https://cdn.modrinth.com/data/example/pack.zip", "b" * 128, "sha512", (), "1.21.1", "alpha",
            )
            catalog = Mock()
            catalog.installed.return_value = [{
                "source": "modrinth", "kind": "datapack", "project_id": "pack-1",
                "path": "world/datapacks/pack.zip", "file_version": "2.0",
                "project_title": "Example Pack",
            }]
            catalog.prepare_install.side_effect = [NoCompatibleVersionError("no stable"), plan]
            catalog.update_datapack.return_value = {
                "updated": True, "status": "aktualisiert", "old_version": "2.0",
                "new_version": "3.0-alpha", "path": "world/datapacks/pack.zip",
                "backup_path": "backups/original.zip", "required_dependencies": [],
            }
            bridge = DashboardBridge(manager=object(), catalog=catalog)
            request = {
                "confirmed": True, "source": "modrinth", "kind": "datapack", "project_id": "pack-1",
                "path": "world/datapacks/pack.zip",
            }
            with patch.object(bridge, "_profile", return_value=profile), patch.object(bridge, "_require_stopped"), patch(
                "minecraft_server_creator.dashboard_bridge.mod_update_lock", return_value=nullcontext()
            ):
                preview = bridge.handle("library.update", request)
                self.assertTrue(preview["confirmation_required"])
                self.assertEqual(preview["release_channel"], "alpha")
                catalog.update_datapack.assert_not_called()

                result = bridge.handle("library.update", {
                    **request,
                    "prerelease_token": preview["prerelease_token"],
                    "release_channel": "alpha",
                })
                self.assertTrue(result["updated"])
                self.assertEqual(result["release_channel"], "alpha")
                catalog.update_datapack.assert_called_once_with(
                    profile,
                    "modrinth",
                    "pack-1",
                    "world/datapacks/pack.zip",
                    allow_beta=False,
                    allow_alpha=True,
                    plan=plan,
                    progress=ANY,
                )

    def test_json_line_protocol_handles_multiple_requests_and_bad_json(self):
        reader = io.StringIO(
            '{"id":1,"method":"bridge.hello","params":{}}\n'
            'not-json\n'
            '{"id":2,"method":"unknown.route","params":{}}\n'
        )
        writer = io.StringIO()
        self.assertEqual(DashboardBridge().serve(reader, writer), 0)
        responses = [json.loads(line) for line in writer.getvalue().splitlines()]
        self.assertEqual(responses[0]["id"], 1)
        self.assertTrue(responses[0]["ok"])
        self.assertEqual(responses[1]["error"]["code"], "invalid_json")
        self.assertEqual(responses[2]["error"]["code"], "DashboardBridgeError")


if __name__ == "__main__":
    unittest.main()
