from __future__ import annotations

import io
import json
import unittest
from unittest.mock import patch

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
