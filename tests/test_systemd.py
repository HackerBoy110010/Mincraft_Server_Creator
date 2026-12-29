import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from minecraft_server_creator.models import ServerProfile
from minecraft_server_creator.systemd import SystemdUserService


class SystemdUnitTests(unittest.TestCase):
    def test_unit_includes_profile_start_and_maximum_heap_values(self):
        with tempfile.TemporaryDirectory() as temp:
            server_dir = Path(temp) / "vanilla"
            server_dir.mkdir()
            (server_dir / "server.jar").write_bytes(b"jar")
            profile = ServerProfile(
                id="vanilla1",
                name="Vanilla test",
                slug="vanilla-test",
                server_type="vanilla",
                minecraft_version="1.21.4",
                java_major=21,
                server_dir=str(server_dir),
                memory_mb=7168,
                memory_min_mb=1536,
            )
            service = SystemdUserService(Path(temp) / "units")
            with patch("minecraft_server_creator.systemd.SystemdUserService.supported", return_value=True):
                with patch.object(service, "_run"):
                    service.install_unit(profile, "/managed/java")
            exec_start = next(
                line for line in service.unit_path(profile).read_text(encoding="utf-8").splitlines()
                if line.startswith("ExecStart=")
            )
            self.assertIn('"-Xms1536M"', exec_start)
            self.assertIn('"-Xmx7168M"', exec_start)

    def test_forge_unit_uses_zgc_when_profile_opts_in(self):
        with tempfile.TemporaryDirectory() as temp:
            server_dir = Path(temp) / "server with spaces"
            launch_target = "libraries/net/minecraftforge/forge/1.21.4-54.1.0/unix_args.txt"
            launch_file = server_dir / launch_target
            launch_file.parent.mkdir(parents=True)
            launch_file.write_text("-cp fake Main", encoding="utf-8")
            profile = ServerProfile(
                id="forge1",
                name="Forge test",
                slug="forge-test",
                server_type="forge",
                minecraft_version="1.21.4",
                java_major=21,
                server_dir=str(server_dir),
                use_zgc=True,
                loader_version="54.1.0",
                launch_mode="args",
                launch_target=launch_target,
            )
            service = SystemdUserService(Path(temp) / "units")
            with patch("minecraft_server_creator.systemd.SystemdUserService.supported", return_value=True):
                with patch.object(service, "_run") as run:
                    service.install_unit(profile, "/managed/java")
            unit = service.unit_path(profile).read_text(encoding="utf-8")
            self.assertIn(f"WorkingDirectory={server_dir.resolve()}", unit)
            self.assertNotIn(f'WorkingDirectory="{server_dir.resolve()}"', unit)
            self.assertIn("KillSignal=SIGINT", unit)
            self.assertIn("SuccessExitStatus=130", unit)
            exec_start = next(line for line in unit.splitlines() if line.startswith("ExecStart="))
            self.assertIn('"/managed/java"', exec_start)
            self.assertIn('"-XX:+UseZGC"', exec_start)
            self.assertIn('"-XX:+ZGenerational"', exec_start)
            self.assertIn('"-XX:ZUncommitDelay=30"', exec_start)
            self.assertIn('"@' + launch_target + '"', exec_start)
            self.assertIn('"nogui"', exec_start)
            self.assertNotIn('"-jar"', exec_start)
            run.assert_called_once_with(["systemctl", "--user", "daemon-reload"])


if __name__ == "__main__":
    unittest.main()
