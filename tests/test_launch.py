import tempfile
import unittest
from pathlib import Path

from minecraft_server_creator.launch import LaunchConfigurationError, build_java_command, validate_profile_launch
from minecraft_server_creator.models import ServerProfile


def make_profile(server_dir, **overrides):
    values = {
        "id": "launch1",
        "name": "Launch test",
        "slug": "launch-test",
        "server_type": "forge",
        "minecraft_version": "1.21.4",
        "java_major": 21,
        "server_dir": str(server_dir),
        "loader_version": "54.1.0",
        "launch_mode": "args",
        "launch_target": "libraries/net/minecraftforge/forge/1.21.4-54.1.0/unix_args.txt",
    }
    values.update(overrides)
    return ServerProfile(**values)


class LaunchTests(unittest.TestCase):
    def test_builds_forge_argfile_command_with_zgc_memory_release_when_opted_in(self):
        with tempfile.TemporaryDirectory() as temp:
            profile = make_profile(temp, memory_mb=7168, use_zgc=True)
            launch_file = Path(temp) / profile.launch_target
            launch_file.parent.mkdir(parents=True)
            launch_file.write_text("-cp fake Main", encoding="utf-8")
            self.assertEqual(validate_profile_launch(profile), launch_file.resolve())
            (Path(temp) / "user_jvm_args.txt").write_text(
                "# Optional example: -XX:+UseG1GC\n-Dexample=true\n", encoding="utf-8"
            )
            self.assertEqual(
                build_java_command(profile, "/managed/java"),
                [
                    "/managed/java",
                    "@user_jvm_args.txt",
                    "-Xms2048M",
                    "-Xmx7168M",
                    "-XX:+UseZGC",
                    "-XX:+ZGenerational",
                    "-XX:+ZUncommit",
                    "-XX:ZUncommitDelay=30",
                    f"@{profile.launch_target}",
                    "nogui",
                ],
            )

    def test_respects_an_explicit_gc_in_user_jvm_args(self):
        with tempfile.TemporaryDirectory() as temp:
            profile = make_profile(temp, memory_mb=7168, use_zgc=True)
            launch_file = Path(temp) / profile.launch_target
            launch_file.parent.mkdir(parents=True)
            launch_file.write_text("-cp fake Main", encoding="utf-8")
            (Path(temp) / "user_jvm_args.txt").write_text("-XX:+UseG1GC\n", encoding="utf-8")

            command = build_java_command(profile, "/managed/java")
            self.assertIn("@user_jvm_args.txt", command)
            self.assertEqual(command[2:4], ["-Xms1024M", "-Xmx7168M"])
            self.assertNotIn("-XX:+UseZGC", command)
            self.assertNotIn("-XX:+ZGenerational", command)
            self.assertNotIn("-XX:+ZUncommit", command)

    def test_builds_vanilla_jar_command_with_zgc_memory_release_when_opted_in(self):
        with tempfile.TemporaryDirectory() as temp:
            jar = Path(temp) / "server.jar"
            jar.write_bytes(b"jar")
            profile = make_profile(
                temp,
                server_type="vanilla",
                use_zgc=True,
                loader_version=None,
                launch_mode="jar",
                launch_target="server.jar",
            )
            self.assertEqual(
                build_java_command(profile, "/managed/java"),
                [
                    "/managed/java",
                    "-Xms2048M",
                    "-Xmx4096M",
                    "-XX:+UseZGC",
                    "-XX:+ZGenerational",
                    "-XX:+ZUncommit",
                    "-XX:ZUncommitDelay=30",
                    "-jar",
                    str(jar.resolve()),
                    "nogui",
                ],
            )

    def test_uses_generational_zgc_default_without_switch_on_java_23_and_newer(self):
        with tempfile.TemporaryDirectory() as temp:
            jar = Path(temp) / "server.jar"
            jar.write_bytes(b"jar")
            profile = make_profile(
                temp,
                server_type="vanilla",
                java_major=25,
                use_zgc=True,
                loader_version=None,
                launch_mode="jar",
                launch_target="server.jar",
            )
            command = build_java_command(profile, "/managed/java")
            self.assertIn("-XX:+UseZGC", command)
            self.assertIn("-XX:+ZUncommit", command)
            self.assertIn("-XX:ZUncommitDelay=30", command)
            self.assertNotIn("-XX:+ZGenerational", command)

    def test_java_21_uses_default_gc_until_zgc_is_explicitly_enabled(self):
        with tempfile.TemporaryDirectory() as temp:
            jar = Path(temp) / "server.jar"
            jar.write_bytes(b"jar")
            profile = make_profile(
                temp,
                server_type="vanilla",
                java_major=21,
                memory_mb=7168,
                loader_version=None,
                launch_mode="jar",
                launch_target="server.jar",
            )
            command = build_java_command(profile, "/managed/java")
            self.assertEqual(command[1:3], ["-Xms1024M", "-Xmx7168M"])
            self.assertNotIn("-XX:+UseZGC", command)
            self.assertNotIn("-XX:+ZUncommit", command)

    def test_uses_configured_start_and_maximum_heap_limits(self):
        with tempfile.TemporaryDirectory() as temp:
            jar = Path(temp) / "server.jar"
            jar.write_bytes(b"jar")
            profile = make_profile(
                temp,
                server_type="vanilla",
                memory_mb=7168,
                memory_min_mb=1536,
                loader_version=None,
                launch_mode="jar",
                launch_target="server.jar",
            )
            command = build_java_command(profile, "/managed/java")
            self.assertEqual(command[1:3], ["-Xms1536M", "-Xmx7168M"])

    def test_keeps_legacy_heap_and_gc_options_on_java_before_21(self):
        with tempfile.TemporaryDirectory() as temp:
            jar = Path(temp) / "server.jar"
            jar.write_bytes(b"jar")
            profile = make_profile(
                temp,
                server_type="vanilla",
                java_major=17,
                loader_version=None,
                launch_mode="jar",
                launch_target="server.jar",
            )
            command = build_java_command(profile, "/managed/java")
            self.assertEqual(command[1:3], ["-Xms1024M", "-Xmx4096M"])
            self.assertNotIn("-XX:+UseZGC", command)
            self.assertNotIn("-XX:+ZGenerational", command)

    def test_clamps_minimum_heap_below_maximum_for_small_profiles(self):
        with tempfile.TemporaryDirectory() as temp:
            jar = Path(temp) / "server.jar"
            jar.write_bytes(b"jar")
            profile = make_profile(
                temp,
                server_type="vanilla",
                memory_mb=1024,
                loader_version=None,
                launch_mode="jar",
                launch_target="server.jar",
            )
            command = build_java_command(profile, "/managed/java")
            self.assertEqual(command[1:3], ["-Xms512M", "-Xmx1024M"])

    def test_fails_closed_if_args_file_is_missing_or_profile_metadata_is_mismatched(self):
        with tempfile.TemporaryDirectory() as temp:
            profile = make_profile(temp)
            with self.assertRaisesRegex(LaunchConfigurationError, "Startdatei fehlt"):
                validate_profile_launch(profile)
            launch_file = Path(temp) / profile.launch_target
            launch_file.parent.mkdir(parents=True)
            launch_file.write_text("args", encoding="utf-8")
            changed = make_profile(temp, launch_target="libraries/other/unix_args.txt")
            with self.assertRaisesRegex(LaunchConfigurationError, "stimmt nicht"):
                validate_profile_launch(changed)


if __name__ == "__main__":
    unittest.main()
