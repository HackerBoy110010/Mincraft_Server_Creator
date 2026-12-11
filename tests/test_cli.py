from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from minecraft_server_creator.catalog import InstallPlan, NoCompatibleVersionError
from minecraft_server_creator.cli import _install_catalog_project, _mods_command, _performance_command, _world_regenerate_command, build_parser, main
from minecraft_server_creator.manager import ManagerError


class CliParserTests(unittest.TestCase):
    def test_create_arguments(self):
        parser = build_parser()
        args = parser.parse_args(["create", "my world", "--type", "vanilla", "--version", "latest", "--java-port", "25570"])
        self.assertEqual(args.command, "create")
        self.assertEqual(args.name, "my world")
        self.assertEqual(args.java_port, 25570)
        forge = parser.parse_args(["create", "modded", "--type", "forge"])
        self.assertEqual(forge.type, "forge")
        arclight = parser.parse_args(
            ["create", "hybrid", "--type", "arclight", "--arclight-loader", "neoforge"]
        )
        self.assertEqual(arclight.arclight_loader, "neoforge")
        catalog_search = parser.parse_args(
            ["catalog", "search", "home", "minimap", "--source", "modrinth", "--kind", "mod"]
        )
        self.assertEqual(catalog_search.catalog_action, "search")
        self.assertEqual(catalog_search.source, "modrinth")
        self.assertEqual(catalog_search.kind, "mod")
        catalog_install = parser.parse_args(
            [
                "catalog", "install", "home", "project-id", "--source", "modrinth", "--kind", "mod",
                "--version-id", "version-id", "--allow-beta", "--allow-prerelease",
            ]
        )
        self.assertEqual(catalog_install.version_id, "version-id")
        self.assertTrue(catalog_install.allow_beta)
        self.assertTrue(catalog_install.allow_prerelease)
        self.assertFalse(catalog_install.allow_alpha)
        forced_pack = parser.parse_args(
            [
                "resource-pack", "set", "home", "--url", "https://cdn.modrinth.com/pack.zip",
                "--sha1", "a" * 40, "--required",
            ]
        )
        self.assertEqual(forced_pack.command, "resource-pack")
        self.assertEqual(forced_pack.resource_pack_action, "set")
        self.assertTrue(forced_pack.required)
        datapack_search = parser.parse_args(
            ["catalog", "search", "home", "terrain", "--source", "curseforge", "--kind", "datapack"]
        )
        self.assertEqual(datapack_search.kind, "datapack")
        self.assertEqual(datapack_search.source, "curseforge")
        geyser = parser.parse_args(["geyser", "install", "fabric-home", "--allow-beta", "--yes"])
        self.assertEqual(geyser.command, "geyser")
        self.assertEqual(geyser.geyser_action, "install")
        self.assertTrue(geyser.allow_beta)
        self.assertTrue(geyser.yes)
        configure_geyser = parser.parse_args(["geyser", "configure", "fabric-home"])
        self.assertEqual(configure_geyser.geyser_action, "configure")
        regenerate = parser.parse_args(
            ["world", "regenerate", "home", "--seed", "oak-valley", "--backup", "--yes"]
        )
        self.assertEqual(regenerate.command, "world")
        self.assertEqual(regenerate.world_action, "regenerate")
        self.assertEqual(regenerate.seed, "oak-valley")
        self.assertTrue(regenerate.backup)
        self.assertTrue(regenerate.yes)
        random_world = parser.parse_args(["world", "regenerate", "home", "--no-backup"])
        self.assertIsNone(random_world.seed)
        self.assertFalse(random_world.backup)

        mods_update = parser.parse_args(["mods", "update", "home", "--backup", "--yes", "--allow-beta", "--allow-alpha"])
        self.assertEqual(mods_update.mods_action, "update")
        self.assertTrue(mods_update.backup)
        self.assertTrue(mods_update.yes)
        self.assertTrue(mods_update.allow_beta)
        self.assertTrue(mods_update.allow_alpha)
        self.assertFalse(mods_update.allow_prerelease)
        self.assertEqual(mods_update.startup_timeout, 180)
        mods_rollback = parser.parse_args(["mods", "rollback", "home", "txn-123", "--yes"])
        self.assertEqual(mods_rollback.transaction_id, "txn-123")
        mods_clumps = parser.parse_args(["mods", "install-clumps", "home", "--yes"])
        self.assertEqual(mods_clumps.mods_action, "install-clumps")
        mods_backups = parser.parse_args(["mods", "backups", "home"])
        self.assertEqual(mods_backups.mods_action, "backups")

    def test_interactive_catalog_install_offers_prerelease_only_after_no_stable_match(self):
        profile = SimpleNamespace(
            slug="home",
            server_dir="/tmp/mcsc-catalog-test",
            minecraft_version="1.21.1",
            ports=SimpleNamespace(java_tcp=25565),
        )
        manager = SimpleNamespace(
            get_profile=lambda _selector: profile,
            services=SimpleNamespace(supported=lambda: True, is_active=lambda _profile: False),
        )
        plan = InstallPlan(
            "modrinth", "mod", "project-1", "example", "Example", "https://modrinth.com/mod/example",
            "example.jar", "2.0-alpha", "https://cdn.modrinth.com/data/example/example.jar",
            "a" * 128, "sha512", (), "1.21.1", "alpha",
        )
        catalog = Mock()
        catalog.destination.return_value = "mods"
        catalog.prepare_install.side_effect = [NoCompatibleVersionError("no stable"), plan]
        catalog.install.return_value = Path("/tmp/mcsc-catalog-test/mods/example.jar")

        with patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: True)), patch(
            "minecraft_server_creator.cli._yes_no", return_value=True
        ) as confirm, patch("minecraft_server_creator.cli.mod_update_lock", return_value=nullcontext()), patch(
            "minecraft_server_creator.cli.tcp_listener_present", return_value=False
        ):
            _install_catalog_project(manager, catalog, "home", "modrinth", "mod", "project-1")

        self.assertEqual(catalog.prepare_install.call_count, 2)
        self.assertEqual(catalog.prepare_install.call_args_list[0].kwargs["include_beta"], False)
        self.assertEqual(catalog.prepare_install.call_args_list[1].kwargs["include_beta"], True)
        self.assertEqual(catalog.prepare_install.call_args_list[1].kwargs["include_alpha"], True)
        self.assertIn("Alpha-Version", confirm.call_args.args[0])
        catalog.install.assert_called_once_with(plan, profile, allow_beta=False, allow_alpha=True)

    def test_noninteractive_catalog_install_needs_explicit_prerelease_opt_in(self):
        profile = SimpleNamespace(
            slug="home", server_dir="/tmp/mcsc-catalog-test", minecraft_version="1.21.1",
            ports=SimpleNamespace(java_tcp=25565),
        )
        manager = SimpleNamespace(
            get_profile=lambda _selector: profile,
            services=SimpleNamespace(supported=lambda: True, is_active=lambda _profile: False),
        )
        catalog = Mock()
        catalog.destination.return_value = "mods"
        catalog.prepare_install.side_effect = NoCompatibleVersionError("no stable")
        with patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: False)), patch(
            "minecraft_server_creator.cli.tcp_listener_present", return_value=False
        ):
            with self.assertRaisesRegex(ManagerError, "--allow-prerelease"):
                _install_catalog_project(manager, catalog, "home", "modrinth", "mod", "project-1", assume_yes=True)
        catalog.install.assert_not_called()

    def test_world_regeneration_requires_explicit_noninteractive_backup_and_confirmation(self):
        class FakeManager:
            def __init__(self):
                self.services = SimpleNamespace(is_active=lambda _profile: False)
                self.calls = []

            @staticmethod
            def get_profile(selector):
                return SimpleNamespace(slug=selector)

            def regenerate_world(self, selector, *, seed, create_backup):
                self.calls.append((selector, seed, create_backup))
                return "world", None

        manager = FakeManager()
        args = SimpleNamespace(server="home", seed="12345", backup=None, yes=True)
        with patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: False)):
            with self.assertRaisesRegex(ManagerError, "--backup oder --no-backup"):
                _world_regenerate_command(manager, args)
            args.backup = False
            args.yes = False
            with self.assertRaisesRegex(ManagerError, "--yes"):
                _world_regenerate_command(manager, args)
            args.yes = True
            _world_regenerate_command(manager, args)

        self.assertEqual(manager.calls, [("home", "12345", False)])

    def test_world_regeneration_interactive_flow_asks_seed_backup_and_confirmation(self):
        class FakeManager:
            def __init__(self):
                self.services = SimpleNamespace(is_active=lambda _profile: False)
                self.calls = []

            @staticmethod
            def get_profile(selector):
                return SimpleNamespace(slug=selector)

            def regenerate_world(self, selector, *, seed, create_backup):
                self.calls.append((selector, seed, create_backup))
                return "world", None

        manager = FakeManager()
        args = SimpleNamespace(server="home", seed=None, backup=None, yes=False)
        with patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: True)):
            with patch("builtins.input", side_effect=["12345", "", "home"]):
                _world_regenerate_command(manager, args)
        self.assertEqual(manager.calls, [("home", "12345", True)])

    def test_mods_command_dispatches_and_clumps_uses_modrinth_project_id(self):
        store = SimpleNamespace(exists=True)
        manager = object()
        with patch("minecraft_server_creator.cli.ConfigStore", return_value=store), patch(
            "minecraft_server_creator.cli.ServerManager", return_value=manager
        ), patch("minecraft_server_creator.cli._ensure_setup") as setup, patch(
            "minecraft_server_creator.cli._mods_command"
        ) as command:
            self.assertEqual(main(["mods", "backups", "home"]), 0)
        setup.assert_called_once_with(manager, store)
        self.assertEqual(command.call_args.args[0], manager)
        self.assertEqual(command.call_args.args[1].mods_action, "backups")

        profile = SimpleNamespace(slug="home")
        manager = SimpleNamespace(get_profile=lambda _selector: profile)
        with patch("minecraft_server_creator.cli.ContentCatalog"), patch(
            "minecraft_server_creator.cli._install_catalog_project"
        ) as install:
            _mods_command(manager, build_parser().parse_args(["mods", "install-clumps", "home", "--yes"]))
        self.assertEqual(install.call_args.args[2:], ("home", "modrinth", "mod", "Wnxd13zP"))
        self.assertTrue(install.call_args.kwargs["assume_yes"])

    def test_noninteractive_mod_update_requires_backup_choice_and_explicit_yes(self):
        profile = SimpleNamespace(slug="home", name="Home", minecraft_version="1.21.1")
        manager = SimpleNamespace(get_profile=lambda _selector: profile)
        candidate = SimpleNamespace(
            plan=SimpleNamespace(project_title="Example", file_version="2.0", release_channel="release"),
            record={"file_version": "1.0"},
        )
        prepared = SimpleNamespace(candidates=(candidate,), skipped=())
        report = SimpleNamespace(
            outcomes=[], backup_dir=None, full_server_backup=None, transaction_id=None, fatal_error=None
        )
        updater = SimpleNamespace(prepare=lambda *_args, **_kwargs: prepared, apply=Mock(return_value=report))
        with patch("minecraft_server_creator.cli.ContentCatalog"), patch(
            "minecraft_server_creator.cli.SafeModUpdater", return_value=updater
        ), patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: False)):
            with self.assertRaisesRegex(ManagerError, "--backup oder --no-backup"):
                _mods_command(manager, build_parser().parse_args(["mods", "update", "home", "--yes"]))
            with self.assertRaisesRegex(ManagerError, "--yes"):
                _mods_command(manager, build_parser().parse_args(["mods", "update", "home", "--no-backup"]))
            _mods_command(
                manager,
                build_parser().parse_args(["mods", "update", "home", "--no-backup", "--yes", "--startup-timeout", "90"]),
            )
        updater.apply.assert_called_once()
        self.assertEqual(updater.apply.call_args.kwargs["startup_timeout"], 90)
        self.assertFalse(updater.apply.call_args.kwargs["full_server_backup"])

    def test_optional_port_can_be_disabled_explicitly(self):
        parser = build_parser()
        args = parser.parse_args(["create", "my-world", "--bedrock-port", "off"])
        self.assertIsNone(args.bedrock_port)

    def test_rcon_item_command_arguments(self):
        args = build_parser().parse_args(["rcon", "set-item", "home", "Alex", "5", "diamond", "3", "--yes"])
        self.assertEqual(args.command, "rcon")
        self.assertEqual(args.rcon_action, "set-item")
        self.assertEqual((args.server, args.player, args.slot, args.item, args.count), ("home", "Alex", 5, "diamond", 3))
        self.assertTrue(args.yes)

    def test_performance_install_arguments(self):
        args = build_parser().parse_args([
            "performance", "install", "eriks-server", "--allow-partial", "--backup", "--yes"
        ])
        self.assertEqual(args.command, "performance")
        self.assertEqual(args.performance_action, "install")
        self.assertEqual(args.server, "eriks-server")
        self.assertTrue(args.backup)
        self.assertTrue(args.yes)
        self.assertTrue(args.allow_partial)

    @staticmethod
    def _performance_cli_fakes():
        profile = SimpleNamespace(
            server_type="fabric",
            name="Home",
            slug="home",
            minecraft_version="1.21.1",
            server_dir="/tmp/mcsc-performance-test",
            ports=SimpleNamespace(java_tcp=25565),
        )
        services = SimpleNamespace(supported=lambda: True, is_active=lambda _profile: False)
        manager = SimpleNamespace(get_profile=lambda _selector: profile, services=services)
        plan = SimpleNamespace(
            project_title="Lithium",
            file_version="1.0.0",
            client_side="optional",
            server_side="required",
        )
        prepared = SimpleNamespace(
            plans=(SimpleNamespace(plan=plan, is_dependency=False, alpha_fallback=False),),
            already_installed=(),
            unavailable=(SimpleNamespace(name="ModernFix", reason="no matching release"),),
        )
        return manager, profile, prepared

    def test_performance_partial_install_requires_opt_in_when_noninteractive(self):
        manager, profile, prepared = self._performance_cli_fakes()
        catalog = object()
        args = build_parser().parse_args(
            ["performance", "install", "home", "--no-backup", "--yes"]
        )
        with patch("minecraft_server_creator.cli.ContentCatalog", return_value=catalog), patch(
            "minecraft_server_creator.cli.prepare_performance_package", return_value=prepared
        ) as prepare, patch(
            "minecraft_server_creator.cli.install_performance_package"
        ) as install, patch(
            "minecraft_server_creator.cli.tcp_listener_present", return_value=False
        ), patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: False)):
            with self.assertRaisesRegex(ManagerError, "benötigt --allow-partial"):
                _performance_command(manager, args)

        prepare.assert_called_once_with(catalog, profile, allow_partial=True)
        install.assert_not_called()

    def test_performance_interactive_user_can_approve_partial_install(self):
        manager, profile, prepared = self._performance_cli_fakes()
        catalog = object()
        args = build_parser().parse_args(
            ["performance", "install", "home", "--no-backup"]
        )
        with patch("minecraft_server_creator.cli.ContentCatalog", return_value=catalog), patch(
            "minecraft_server_creator.cli.prepare_performance_package", return_value=prepared
        ), patch(
            "minecraft_server_creator.cli.install_performance_package", return_value=[]
        ) as install, patch(
            "minecraft_server_creator.cli.tcp_listener_present", return_value=False
        ), patch(
            "minecraft_server_creator.cli.mod_update_lock", return_value=nullcontext()
        ), patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: True)), patch(
            "minecraft_server_creator.cli._yes_no", side_effect=[True, True]
        ) as ask:
            _performance_command(manager, args)

        self.assertEqual(ask.call_count, 2)
        self.assertIn("Fehlende Mods auslassen", ask.call_args_list[0].args[0])
        self.assertIn("installieren", ask.call_args_list[1].args[0])
        self.assertTrue(all(call.kwargs["default"] is False for call in ask.call_args_list))
        self.assertEqual(install.call_args.args, (catalog, profile, prepared))

    def test_performance_interactive_decline_leaves_files_untouched(self):
        manager, _profile, prepared = self._performance_cli_fakes()
        catalog = object()
        args = build_parser().parse_args(
            ["performance", "install", "home", "--no-backup", "--yes"]
        )
        with patch("minecraft_server_creator.cli.ContentCatalog", return_value=catalog), patch(
            "minecraft_server_creator.cli.prepare_performance_package", return_value=prepared
        ), patch(
            "minecraft_server_creator.cli.install_performance_package"
        ) as install, patch(
            "minecraft_server_creator.cli.tcp_listener_present", return_value=False
        ), patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: True)), patch(
            "minecraft_server_creator.cli._yes_no", return_value=False
        ) as ask:
            _performance_command(manager, args)

        ask.assert_called_once()
        install.assert_not_called()

    def test_performance_allow_partial_flag_is_noninteractive_opt_in(self):
        manager, profile, prepared = self._performance_cli_fakes()
        catalog = object()
        args = build_parser().parse_args(
            ["performance", "install", "home", "--allow-partial", "--no-backup", "--yes"]
        )
        with patch("minecraft_server_creator.cli.ContentCatalog", return_value=catalog), patch(
            "minecraft_server_creator.cli.prepare_performance_package", return_value=prepared
        ), patch(
            "minecraft_server_creator.cli.install_performance_package", return_value=[]
        ) as install, patch(
            "minecraft_server_creator.cli.tcp_listener_present", return_value=False
        ), patch(
            "minecraft_server_creator.cli.mod_update_lock", return_value=nullcontext()
        ), patch("minecraft_server_creator.cli.sys.stdin", SimpleNamespace(isatty=lambda: False)):
            _performance_command(manager, args)

        self.assertEqual(install.call_args.args, (catalog, profile, prepared))

    def test_dashboard_bridge_requires_stdio_mode(self):
        parser = build_parser()
        args = parser.parse_args(["dashboard-bridge", "--stdio"])
        self.assertEqual(args.command, "dashboard-bridge")
        self.assertTrue(args.stdio)
        with self.assertRaises(SystemExit):
            parser.parse_args(["dashboard-bridge"])

    def test_dashboard_bridge_command_runs_stdio_handler(self):
        from minecraft_server_creator import dashboard_bridge

        with patch("minecraft_server_creator.cli.ConfigStore"), patch(
            "minecraft_server_creator.cli.ServerManager"
        ), patch.object(dashboard_bridge, "serve_stdio", return_value=0) as serve:
            self.assertEqual(main(["dashboard-bridge", "--stdio"]), 0)
        serve.assert_called_once_with()

    def test_help_parser_has_expected_commands(self):
        parser = build_parser()
        choices = parser._subparsers._group_actions[0].choices
        self.assertIn("create", choices)
        self.assertIn("configure", choices)
        self.assertIn("rcon", choices)
        self.assertIn("catalog", choices)
        self.assertIn("mods", choices)
        self.assertIn("performance", choices)
        self.assertIn("resource-pack", choices)
        self.assertIn("geyser", choices)
        self.assertIn("world", choices)
        self.assertIn("start", choices)
        self.assertIn("autostart", choices)


if __name__ == "__main__":
    unittest.main()
