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
