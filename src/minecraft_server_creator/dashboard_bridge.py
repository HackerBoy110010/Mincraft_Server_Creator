from __future__ import annotations

from datetime import datetime, timezone
import json
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, TextIO

from . import __version__
from .catalog import CatalogError, ContentCatalog, InstallPlan, NoCompatibleVersionError
from .config import ConfigError
from .dashboard_files import DashboardFileError, SafeProfileFiles
from .geyser import GeyserError
from .manager import ManagerError, ServerManager
from .mod_updates import ModUpdateError, SafeModUpdater, mod_update_lock
from .properties import read_properties
from .systemd import SystemdError

PROTOCOL_VERSION = 1
MAX_REQUEST_BYTES = 16 * 1024 * 1024
MAX_LOG_LINES = 500
_PROFILE_SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*\Z")
_PLAYER_NAME = re.compile(r"[A-Za-z0-9_]{1,16}\Z")


class DashboardBridgeError(RuntimeError):
    """A dashboard request was refused or failed safely."""


class DashboardBridge:
    """Allow-listed JSON-lines bridge, intended to run only inside an authenticated SSH session."""

    def __init__(self, manager: ServerManager | None = None, catalog: ContentCatalog | None = None) -> None:
        self.manager = manager or ServerManager()
        self.catalog = catalog or ContentCatalog()
        self._files: dict[str, SafeProfileFiles] = {}
        self._pending_catalog_approvals: dict[str, dict[str, Any]] = {}
        self._writer: TextIO | None = None
        self._request_id: str | int | None = None

    def close(self) -> None:
        for file_manager in self._files.values():
            file_manager.cleanup()
        self._files.clear()
        self._pending_catalog_approvals.clear()

    @staticmethod
    def _catalog_profile_binding(profile: Any) -> tuple[str, ...]:
        return (
            str(profile.slug),
            str(Path(profile.server_dir).expanduser().resolve()),
            str(profile.minecraft_version),
            str(getattr(profile, "server_type", "")),
            str(getattr(profile, "loader_family", None) or ""),
            str(getattr(profile, "loader_version", None) or ""),
        )

    def _stage_catalog_prerelease(
        self,
        *,
        operation: str,
        profile: Any,
        source: str,
        kind: str,
        project_id: str,
        path: str | None,
        plan: InstallPlan,
        payload: Any,
    ) -> str:
        now = time.monotonic()
        self._pending_catalog_approvals = {
            token: item for token, item in self._pending_catalog_approvals.items()
            if item["expires_at"] > now
        }
        while len(self._pending_catalog_approvals) >= 16:
            self._pending_catalog_approvals.pop(next(iter(self._pending_catalog_approvals)))
        token = secrets.token_urlsafe(32)
        self._pending_catalog_approvals[token] = {
            "operation": operation,
            "profile": self._catalog_profile_binding(profile),
            "source": source,
            "kind": kind,
            "project_id": project_id,
            "path": path,
            "release_channel": plan.release_channel,
            "expires_at": now + 10 * 60,
            "payload": payload,
        }
        return token

    def _consume_catalog_prerelease(
        self,
        params: dict[str, Any],
        *,
        operation: str,
        profile: Any,
        source: str,
        kind: str,
        project_id: str,
        path: str | None,
    ) -> Any:
        token = params.get("prerelease_token")
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token):
            raise DashboardBridgeError("Die ausdrückliche Prerelease-Bestätigung fehlt oder ist ungültig.")
        item = self._pending_catalog_approvals.pop(token, None)
        if item is None or item["expires_at"] <= time.monotonic():
            raise DashboardBridgeError("Der Prerelease-Plan ist abgelaufen oder wurde bereits verwendet. Bitte lade die Bibliothek neu.")
        if (
            item["operation"] != operation
            or item["profile"] != self._catalog_profile_binding(profile)
            or item["source"] != source
            or item["kind"] != kind
            or item["project_id"] != project_id
            or item["path"] != path
            or item["release_channel"] != params.get("release_channel")
            or item["release_channel"] not in {"beta", "alpha"}
        ):
            raise DashboardBridgeError("Die Prerelease-Bestätigung passt nicht mehr zu Profil, Datei oder ausgewählter Version.")
        return item["payload"]

    @staticmethod
    def _write(writer: TextIO, payload: dict[str, Any]) -> None:
        writer.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
        writer.flush()

    def _progress(self, data: dict[str, Any]) -> None:
        if self._writer is not None and self._request_id is not None:
            self._write(self._writer, {"event": "progress", "id": self._request_id, "data": data})

    def handle(self, method: str, params: dict[str, Any]) -> Any:
        routes = {
            "bridge.hello": self._hello,
            "profiles.list": self._profiles,
            "dashboard.snapshot": self._snapshot,
            "server.logs": self._logs,
            "server.backup": self._backup,
            "server.version.options": self._server_version_options,
            "server.version.update": self._server_version_update,
            "server.start": self._start,
            "server.stop": self._stop,
            "server.restart": self._restart,
            "server.autostart": self._autostart,
            "eula.accept": self._accept_eula,
            "settings.get": self._settings,
            "settings.update": self._update_settings,
            "settings.memory.set": self._set_memory_limits,
            "settings.zgc.set": self._set_zgc_enabled,
            "rcon.enable": self._enable_rcon,
            "geyser.config.get": self._geyser_config_get,
            "geyser.config.update": self._geyser_config_update,
            "geyser.config.update_yaml": self._geyser_config_update_yaml,
            "players.list": self._players,
            "players.permissions": self._permissions,
            "players.permission_action": self._permission_action,
            "library.search": self._library_search,
            "library.install": self._library_install,
            "library.installed": self._library_installed,
            "library.update": self._library_update,
        }
        if method.startswith("files."):
            return self._files_request(method, params)
        handler = routes.get(method)
        if handler is None:
            raise DashboardBridgeError(f"Unbekannte Dashboard-Funktion: {method}")
        return handler(params)

    @staticmethod
    def _hello(_params: dict[str, Any]) -> dict[str, Any]:
        return {
            "application": "Minecraft Server Creator",
            "protocol": "mcsc-dashboard",
            "protocol_version": PROTOCOL_VERSION,
            "mcsc_version": __version__,
            "capabilities": [
                "profiles", "server-control", "server-backup", "server-version-update", "eula", "autostart", "logs", "settings", "files",
                "players", "player-permissions", "rcon-local", "geyser-settings", "library-modrinth", "library-update", "mcsc-update",
            ],
        }

    @staticmethod
    def _public_profile(profile: Any) -> dict[str, Any]:
        return {
            "id": profile.id,
            "name": profile.name,
            "slug": profile.slug,
            "server_dir": profile.server_dir,
            "server_type": profile.server_type,
            "minecraft_version": profile.minecraft_version,
            "loader_version": profile.loader_version,
            "loader_family": profile.loader_family,
            "java_major": profile.java_major,
            "memory_mb": profile.memory_mb,
            "memory_min_mb": getattr(profile, "effective_memory_min_mb", None),
            "use_zgc": getattr(profile, "use_zgc", False),
            "java_port": profile.ports.java_tcp,
            "autostart": profile.auto_start_on_boot,
            "eula_accepted": profile.eula_accepted,
        }

    def _profiles(self, _params: dict[str, Any]) -> dict[str, Any]:
        return {"profiles": [self._public_profile(item) for item in self.manager.load().profiles]}

    def _profile(self, params: dict[str, Any]) -> Any:
        slug = params.get("profile")
        if not isinstance(slug, str) or not _PROFILE_SLUG.fullmatch(slug):
            raise DashboardBridgeError("Wähle ein gültiges MCSC-Profil aus.")
        try:
            profile = self.manager.get_profile(slug)
        except ConfigError as exc:
            raise DashboardBridgeError(str(exc)) from exc
        if profile.slug != slug:
            raise DashboardBridgeError("Es sind ausschließlich MCSC-Profil-Slugs als Ziel erlaubt.")
        self._profile_root(profile)
        return profile

    def _profile_root(self, profile: Any) -> Path:
        try:
            probe = SafeProfileFiles(profile.server_dir)
        except DashboardFileError as exc:
            raise DashboardBridgeError(f"Der Serverordner kann nicht sicher verwendet werden: {exc}") from exc
        try:
            root = probe.root
            cached = self._files.get(profile.slug)
            if cached is not None and cached.root != root:
                raise DashboardBridgeError("Der Serverpfad des Profils hat sich während der Verbindung geändert. Trenne und verbinde erneut.")
            return root
        finally:
            probe.cleanup()

    def _properties_path(self, profile: Any) -> Path:
        path = self._profile_root(profile) / "server.properties"
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise DashboardBridgeError("server.properties muss eine reguläre Datei und darf kein symbolischer Link sein.")
        return path

    def _eula_path(self, profile: Any) -> Path:
        path = self._profile_root(profile) / "eula.txt"
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise DashboardBridgeError("eula.txt muss eine reguläre Datei und darf kein symbolischer Link sein.")
        return path

    def _file_manager(self, profile: Any) -> SafeProfileFiles:
        files = self._files.get(profile.slug)
        if files is None:
            files = SafeProfileFiles(profile.server_dir)
            self._files[profile.slug] = files
        return files

    def _unit_state(self, profile: Any) -> dict[str, Any]:
        unit = self.manager.services.unit_name(profile)
        try:
            result = subprocess.run(
                ["systemctl", "--user", "show", unit, "--property=ActiveState", "--property=SubState", "--property=MainPID", "--property=MemoryCurrent", "--property=CPUUsageNSec", "--no-pager"],
                text=True,
                capture_output=True,
                timeout=8,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return {"state": "unknown", "detail": str(exc)}
        values: dict[str, str] = {}
        for line in result.stdout.splitlines():
            key, separator, value = line.partition("=")
            if separator:
                values[key] = value.strip()
        active = values.get("ActiveState", "unknown")
        state = "running" if active == "active" else "failed" if active == "failed" else "stopped" if active == "inactive" else "stopping" if active == "deactivating" else "starting" if active == "activating" else "unknown"

        def as_integer(key: str) -> int | None:
            value = values.get(key, "")
            return int(value) if value.isdigit() else None

        return {
            "state": state,
            "active_state": active,
            "sub_state": values.get("SubState"),
            "main_pid": as_integer("MainPID"),
            "memory_bytes": as_integer("MemoryCurrent"),
            "cpu_usage_ns": as_integer("CPUUsageNSec"),
            "unit_found": result.returncode == 0,
        }

    def _require_stopped(self, profile: Any, operation: str) -> None:
        state = self._unit_state(profile)
        if not state.get("unit_found") or state.get("active_state") != "inactive":
            current = state.get("state", "unknown")
            raise DashboardBridgeError(f"{operation} ist nur bei sicher gestopptem Server erlaubt (aktueller Zustand: {current}).")

    def _snapshot(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        properties = read_properties(self._properties_path(profile))
        server = self._unit_state(profile)
        try:
            max_players = int(properties.get("max-players", "20"))
        except ValueError:
            max_players = None
        players_online: int | None = None
        players_available = False
        if server["state"] == "running" and self.manager.rcon_is_enabled(profile.slug):
            try:
                players_online = self._player_count(self.manager.rcon_players(profile.slug))
                players_available = players_online is not None
            except ManagerError:
                pass
        memory = server.get("memory_bytes")
        return {
            "profile": self._public_profile(profile),
            "server": server,
            "players_online": players_online,
            "players_available": players_available,
            "max_players": max_players,
            "motd": properties.get("motd", profile.name),
            "world_name": properties.get("level-name", "world"),
            "whitelist_enabled": properties.get("white-list", "false").lower() in {"true", "1", "yes"},
            "rcon_enabled": self.manager.rcon_is_enabled(profile.slug),
            "memory_used_mb": round(memory / (1024 * 1024), 1) if isinstance(memory, int) else None,
            "captured_at": datetime.now(timezone.utc).isoformat(),
        }

    @staticmethod
    def _player_count(output: str) -> int | None:
        match = re.search(r"There are\s+(\d+)\s+of\s+(?:a max of\s+)?\d+\s+players online", output, re.IGNORECASE)
        return int(match.group(1)) if match else None

    def _logs(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        requested = params.get("limit", 200)
        limit = max(20, min(MAX_LOG_LINES, requested if isinstance(requested, int) and not isinstance(requested, bool) else 200))
        unit = self.manager.services.unit_name(profile)
        try:
            result = subprocess.run(
                ["journalctl", "--user", "-u", unit, "-n", str(limit), "--no-pager", "-o", "short-iso-precise"],
                text=True,
                capture_output=True,
                timeout=12,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise DashboardBridgeError(f"Serverlogs konnten nicht gelesen werden: {exc}") from exc
        if result.returncode != 0:
            detail = (result.stderr or result.stdout).strip()
            raise DashboardBridgeError(detail or "journalctl konnte die Serverlogs nicht lesen.")
        return {"lines": result.stdout.splitlines()[-limit:], "captured_at": datetime.now(timezone.utc).isoformat()}

    def _backup(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Vollständiges Server-Backup")
        profile = self._profile(params)
        self._require_stopped(profile, "Vollständiges Server-Backup")
        try:
            with mod_update_lock(profile):
                self._require_stopped(profile, "Vollständiges Server-Backup")
                archive = self.manager.backup(
                    profile.slug,
                    progress=lambda message: self._progress({"phase": message}),
                )
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        root = self._profile_root(profile)
        return {"path": archive.relative_to(root).as_posix(), "verified": True}

    def _server_version_options(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        minecraft_version = params.get("minecraft_version")
        if minecraft_version is not None and not isinstance(minecraft_version, str):
            raise DashboardBridgeError("Die Minecraft-Version muss als Text übergeben werden.")
        try:
            return self.manager.server_version_options(profile.slug, minecraft_version)
        except ManagerError as exc:
            raise DashboardBridgeError(str(exc)) from exc

    def _server_version_update(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Minecraft-/Fabric-Versionswechsel mit Pflicht-Backup")
        profile = self._profile(params)
        minecraft_version = params.get("minecraft_version")
        loader_version = params.get("loader_version")
        if not isinstance(minecraft_version, str):
            raise DashboardBridgeError("Wähle eine Minecraft-Version aus.")
        if loader_version is not None and not isinstance(loader_version, str):
            raise DashboardBridgeError("Die Fabric-Loader-Version ist ungültig.")
        self._require_stopped(profile, "Minecraft-/Fabric-Versionswechsel")
        try:
            with mod_update_lock(profile):
                self._require_stopped(profile, "Minecraft-/Fabric-Versionswechsel")
                return self.manager.update_server_version(
                    profile.slug,
                    minecraft_version,
                    loader_version=loader_version,
                    progress=lambda message: self._progress({"phase": message}),
                )
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc

    def _geyser_config_get(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        if profile.server_type != "fabric":
            raise DashboardBridgeError("Geyser-Fabric-Einstellungen sind nur für Fabric-Profile verfügbar.")
        try:
            return self.manager.geyser.read_configuration(profile)
        except GeyserError as exc:
            raise DashboardBridgeError(str(exc)) from exc

    def _geyser_config_update(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Geyser-Einstellungen speichern")
        profile = self._profile(params)
        if profile.server_type != "fabric":
            raise DashboardBridgeError("Geyser-Fabric-Einstellungen sind nur für Fabric-Profile verfügbar.")
        changes = params.get("settings")
        expected_sha256 = params.get("expected_sha256")
        if not isinstance(changes, dict) or not isinstance(expected_sha256, str):
            raise DashboardBridgeError("Geyser-Optionen oder Prüfsumme sind ungültig.")
        self._require_stopped(profile, "Geyser-Einstellungen ändern")
        relative_path = "config/Geyser-Fabric/config.yml"
        try:
            with mod_update_lock(profile):
                self._require_stopped(profile, "Geyser-Einstellungen ändern")
                files = self._file_manager(profile)
                current = files.read_text(relative_path)
                if current["sha256"] != expected_sha256:
                    raise DashboardBridgeError("Die Geyser-Konfiguration wurde seit dem Laden geändert. Bitte neu laden.")
                updated = self.manager.geyser.patch_configuration_settings(current["content"], changes)
                saved = files.write_text(relative_path, updated, expected_sha256)
                parsed = self.manager.geyser.parse_configuration(updated)
                return {**saved, "content": updated, "settings": self.manager.geyser.settings_from_configuration(parsed)}
        except GeyserError as exc:
            raise DashboardBridgeError(str(exc)) from exc

    def _geyser_config_update_yaml(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Erweiterte Geyser-YAML speichern")
        profile = self._profile(params)
        if profile.server_type != "fabric":
            raise DashboardBridgeError("Geyser-Fabric-Einstellungen sind nur für Fabric-Profile verfügbar.")
        content = params.get("content")
        expected_sha256 = params.get("expected_sha256")
        if not isinstance(content, str) or not isinstance(expected_sha256, str):
            raise DashboardBridgeError("Geyser-YAML oder Prüfsumme ist ungültig.")
        self._require_stopped(profile, "Erweiterte Geyser-Einstellungen ändern")
        relative_path = "config/Geyser-Fabric/config.yml"
        try:
            parsed = self.manager.geyser.parse_configuration(content)
            with mod_update_lock(profile):
                self._require_stopped(profile, "Erweiterte Geyser-Einstellungen ändern")
                saved = self._file_manager(profile).write_text(relative_path, content, expected_sha256)
            return {**saved, "content": content, "settings": self.manager.geyser.settings_from_configuration(parsed)}
        except GeyserError as exc:
            raise DashboardBridgeError(str(exc)) from exc

    @staticmethod
    def _confirm(params: dict[str, Any], label: str) -> None:
        if params.get("confirmed") is not True:
            raise DashboardBridgeError(f"{label} benötigt eine ausdrückliche Bestätigung in der Oberfläche.")

    def _start(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Serverstart")
        profile = self._profile(params)
        try:
            with mod_update_lock(profile):
                started = self.manager.start(profile.slug, confirm_linger=lambda: False)
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {"profile": started.slug, "state": "starting"}

    def _stop(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Serverstopp")
        profile = self._profile(params)
        try:
            with mod_update_lock(profile):
                stopped = self.manager.stop(profile.slug)
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {"profile": stopped.slug, "state": "stopped"}

    def _restart(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Serverneustart")
        profile = self._profile(params)
        try:
            with mod_update_lock(profile):
                self.manager.stop(profile.slug)
                started = self.manager.start(profile.slug, confirm_linger=lambda: False)
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {"profile": started.slug, "state": "starting"}

    def _autostart(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Autostart-Änderung")
        profile = self._profile(params)
        enabled = params.get("enabled")
        if not isinstance(enabled, bool):
            raise DashboardBridgeError("Autostart muss ausdrücklich ein- oder ausgeschaltet werden.")
        try:
            updated = self.manager.set_autostart(profile.slug, enabled)
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {"autostart": updated.auto_start_on_boot, "profile": updated.slug}

    def _accept_eula(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        if params.get("accepted") is not True:
            raise DashboardBridgeError("Die EULA kann nur nach ausdrücklicher Zustimmung bestätigt werden.")
        self._eula_path(profile)
        self._require_stopped(profile, "EULA-Zustimmung")
        try:
            with mod_update_lock(profile):
                self.manager.accept_eula(profile.slug, True)
                accepted = self.manager.get_profile(profile.slug)
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {"profile": accepted.slug, "eula_accepted": True}

    def _settings(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        properties = read_properties(self._properties_path(profile))
        return {
            "settings": {
                "motd": properties.get("motd", profile.name),
                "max_players": properties.get("max-players", "20"),
                "difficulty": properties.get("difficulty", "normal"),
                "gamemode": properties.get("gamemode", "survival"),
                "pvp": properties.get("pvp", "true").lower() in {"true", "1", "yes"},
                "whitelist": properties.get("white-list", "false").lower() in {"true", "1", "yes"},
                "view_distance": properties.get("view-distance", "10"),
                "simulation_distance": properties.get("simulation-distance", "10"),
                "spawn_protection": properties.get("spawn-protection", "16"),
                "memory_mb": profile.memory_mb,
                "memory_min_mb": getattr(profile, "effective_memory_min_mb", None),
                "use_zgc": getattr(profile, "use_zgc", False),
                "java_port": profile.ports.java_tcp,
                "autostart": profile.auto_start_on_boot,
            },
            "server_running": self.manager.services.is_active(profile),
        }

    def _set_memory_limits(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        minimum_mb = params.get("min_mb")
        maximum_mb = params.get("max_mb")
        if (
            isinstance(minimum_mb, bool)
            or not isinstance(minimum_mb, int)
            or isinstance(maximum_mb, bool)
            or not isinstance(maximum_mb, int)
        ):
            raise DashboardBridgeError("Minimales und maximales Heap-Limit müssen ganzzahlige MB-Werte sein.")
        self._require_stopped(profile, "Heap-Limits ändern")
        try:
            with mod_update_lock(profile):
                self._require_stopped(profile, "Heap-Limits ändern")
                updated = self.manager.set_memory_limits(profile.slug, minimum_mb, maximum_mb)
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {
            "memory_min_mb": updated.effective_memory_min_mb,
            "memory_mb": updated.memory_mb,
            "restart_required": True,
        }

    def _set_zgc_enabled(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        enabled = params.get("enabled")
        if not isinstance(enabled, bool):
            raise DashboardBridgeError("Die ZGC-Auswahl muss ausdrücklich an oder aus sein.")
        self._require_stopped(profile, "Garbage-Collector-Auswahl ändern")
        try:
            with mod_update_lock(profile):
                self._require_stopped(profile, "Garbage-Collector-Auswahl ändern")
                updated = self.manager.set_zgc_enabled(profile.slug, enabled)
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {
            "use_zgc": updated.use_zgc,
            "memory_min_mb": updated.effective_memory_min_mb,
            "restart_required": True,
        }

    def _update_settings(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        self._require_stopped(profile, "Serveroptionen ändern")
        self._properties_path(profile)
        files = self._file_manager(profile)
        before = files.read_text("server.properties")
        changes = params.get("settings")
        if not isinstance(changes, dict) or not changes:
            raise DashboardBridgeError("Es wurden keine Serveroptionen zum Speichern übergeben.")
        mapping = {
            "motd": "motd", "max_players": "max-players", "difficulty": "difficulty", "gamemode": "gamemode",
            "pvp": "pvp", "whitelist": "white-list", "view_distance": "view-distance",
            "simulation_distance": "simulation-distance", "spawn_protection": "spawn-protection",
        }
        unknown = set(changes) - set(mapping)
        if unknown:
            raise DashboardBridgeError(f"Unbekannte oder noch nicht unterstützte Serveroption(en): {', '.join(sorted(unknown))}")
        with mod_update_lock(profile):
            self._require_stopped(profile, "Serveroptionen ändern")
            current = files.read_text("server.properties")
            if current["sha256"] != before["sha256"]:
                raise DashboardBridgeError("server.properties wurde seit dem Laden geändert. Bitte lade die Optionen neu.")
            backup = files.backup_file("server.properties", before["sha256"])
            self.manager.update_settings(profile.slug, {mapping[key]: value for key, value in changes.items()})
        result = self._settings({"profile": profile.slug})
        result["backup_path"] = backup["backup_path"]
        return result

    def _enable_rcon(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Lokale RCON-Einrichtung")
        profile = self._profile(params)
        self._require_stopped(profile, "Lokales RCON einrichten")
        self._properties_path(profile)
        if (self._profile_root(profile) / "config").is_symlink():
            raise DashboardBridgeError("Der lokale Konfigurationsordner darf kein symbolischer Link sein.")
        try:
            with mod_update_lock(profile):
                self._require_stopped(profile, "Lokales RCON einrichten")
                self.manager.enable_rcon(profile.slug)
        except (ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {"enabled": True, "bound_to": "127.0.0.1", "restart_required": True}

    def _players(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        self._properties_path(profile)
        if not self.manager.services.is_active(profile):
            return {"available": True, "online": [], "reason": "Der Server ist gestoppt."}
        if not self.manager.rcon_is_enabled(profile.slug):
            return {"available": False, "online": [], "reason": "Für Live-Spielerdaten muss lokales RCON eingerichtet sein."}
        try:
            output = self.manager.rcon_players(profile.slug)
        except ManagerError as exc:
            return {"available": False, "online": [], "reason": str(exc)}
        match = re.search(r"online:\s*(.*?)\s*$", output.strip(), re.IGNORECASE)
        names = [] if not match or not match.group(1).strip() else [name.strip() for name in match.group(1).split(",")]
        online = [name for name in names if _PLAYER_NAME.fullmatch(name)]
        return {"available": True, "online": online, "raw": output}

    @staticmethod
    def _read_json_list(server_dir: Path, filename: str) -> list[dict[str, Any]]:
        path = server_dir / filename
        if path.is_symlink():
            raise DashboardBridgeError(f"{filename} darf kein symbolischer Link sein.")
        if not path.exists():
            return []
        if not path.is_file() or path.stat().st_size > 2 * 1024 * 1024:
            raise DashboardBridgeError(f"{filename} ist keine sichere, reguläre Verwaltungsdatei.")
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            raise DashboardBridgeError(f"{filename} kann nicht gelesen werden: {exc}") from exc
        if not isinstance(data, list) or any(not isinstance(item, dict) for item in data):
            raise DashboardBridgeError(f"{filename} enthält kein erwartetes JSON-Array.")
        return data

    def _permissions(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        self._properties_path(profile)
        root = self._profile_root(profile)
        return {
            "operators": self._read_json_list(root, "ops.json"),
            "whitelist": self._read_json_list(root, "whitelist.json"),
            "banned_players": self._read_json_list(root, "banned-players.json"),
            "rcon_enabled": self.manager.rcon_is_enabled(profile.slug),
            "server_running": self.manager.services.is_active(profile),
        }

    def _permission_action(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Spielerrechte ändern")
        profile = self._profile(params)
        self._properties_path(profile)
        actions = {
            "whitelist_enable": ("simple", "whitelist on"),
            "whitelist_disable": ("simple", "whitelist off"),
        }
        player_actions = {
            "operator_add": "op", "operator_remove": "deop", "whitelist_add": "whitelist add",
            "whitelist_remove": "whitelist remove", "ban": "ban", "pardon": "pardon", "kick": "kick",
        }
        action = params.get("action")
        if action in actions:
            command = actions[action][1]
        elif action in player_actions:
            player = params.get("player")
            if not isinstance(player, str) or not _PLAYER_NAME.fullmatch(player):
                raise DashboardBridgeError("Der Spielername ist ungültig.")
            command = f"{player_actions[action]} {player}"
        else:
            raise DashboardBridgeError("Diese Spielerrechte-Aktion ist nicht freigegeben.")
        with mod_update_lock(profile):
            if not self.manager.services.is_active(profile):
                raise DashboardBridgeError("Spieleraktionen über RCON benötigen einen laufenden Server.")
            if not self.manager.rcon_is_enabled(profile.slug):
                raise DashboardBridgeError("Für Live-Spieleraktionen muss lokales RCON aktiviert sein.")
            with self.manager._rcon_client(profile) as client:
                response = client.command(command)
        return {"action": action, "response": response}

    def _library_search(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        kind = params.get("kind")
        query = params.get("query")
        if kind not in {"mod", "datapack", "plugin"} or not isinstance(query, str):
            raise DashboardBridgeError("Wähle einen Inhaltstyp und Suchbegriff aus.")
        results = self.catalog.search("modrinth", kind, query, profile, limit=20)
        return {"projects": [item.__dict__ for item in results]}

    def _library_install(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Modrinth-Installation")
        profile = self._profile(params)
        project_id = params.get("project_id")
        kind = params.get("kind")
        if kind not in {"mod", "datapack", "plugin"} or not isinstance(project_id, str) or len(project_id) > 64:
            raise DashboardBridgeError("Die Katalogauswahl ist ungültig.")
        self._require_stopped(profile, "Katalogdateien installieren")
        token = params.get("prerelease_token")
        if token is not None:
            plan = self._consume_catalog_prerelease(
                params,
                operation="install",
                profile=profile,
                source="modrinth",
                kind=kind,
                project_id=project_id,
                path=None,
            )
        else:
            try:
                plan = self.catalog.prepare_install("modrinth", kind, project_id, profile)
            except NoCompatibleVersionError as stable_error:
                try:
                    fallback_plan = self.catalog.prepare_install(
                        "modrinth", kind, project_id, profile, include_beta=True, include_alpha=True
                    )
                except NoCompatibleVersionError as fallback_error:
                    raise DashboardBridgeError(str(fallback_error)) from stable_error
                if fallback_plan.release_channel != "release":
                    approval = self._stage_catalog_prerelease(
                        operation="install",
                        profile=profile,
                        source="modrinth",
                        kind=kind,
                        project_id=project_id,
                        path=None,
                        plan=fallback_plan,
                        payload=fallback_plan,
                    )
                    return {
                        "confirmation_required": True,
                        "prerelease_token": approval,
                        "stable_available": False,
                        "release_channel": fallback_plan.release_channel,
                        "project_title": fallback_plan.project_title,
                        "file_version": fallback_plan.file_version,
                        "file_name": fallback_plan.file_name,
                        "required_dependencies": list(fallback_plan.required_dependencies),
                    }
                plan = fallback_plan
        if not isinstance(plan, InstallPlan):
            raise DashboardBridgeError("Der Installationsplan ist ungültig.")
        with mod_update_lock(profile):
            self._require_stopped(profile, "Katalogdateien installieren")
            installed = self.catalog.install(
                plan,
                profile,
                allow_beta=plan.release_channel == "beta",
                allow_alpha=plan.release_channel == "alpha",
                progress=lambda received, total: self._progress({"phase": "download", "received": received, "total": total, "file": plan.file_name}),
            )
        return {
            "path": installed.relative_to(Path(profile.server_dir).resolve()).as_posix(),
            "project_title": plan.project_title,
            "file_version": plan.file_version,
            "release_channel": plan.release_channel,
            "kind": kind,
            "required_dependencies": list(plan.required_dependencies),
        }

    def _library_installed(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        try:
            return {"items": self.catalog.installed(profile)}
        except CatalogError as exc:
            raise DashboardBridgeError(str(exc)) from exc

    def _library_update(self, params: dict[str, Any]) -> dict[str, Any]:
        self._confirm(params, "Katalog-Update")
        profile = self._profile(params)
        source = params.get("source")
        kind = params.get("kind")
        project_id = params.get("project_id")
        relative_path = params.get("path")
        if not isinstance(source, str) or source not in {"modrinth", "curseforge"}:
            raise DashboardBridgeError("Wähle eine unterstützte Katalogquelle aus.")
        if not isinstance(kind, str) or kind not in {"mod", "datapack"}:
            raise DashboardBridgeError("Einzelupdates sind nur für Mods und Datapacks verfügbar.")
        if not isinstance(project_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", project_id):
            raise DashboardBridgeError("Die Projekt-ID des Katalogeintrags ist ungültig.")
        if (
            not isinstance(relative_path, str)
            or not relative_path
            or len(relative_path) > 1024
            or "\\" in relative_path
            or "\x00" in relative_path
        ):
            raise DashboardBridgeError("Der ausgewählte Katalogpfad ist ungültig.")
        self._require_stopped(profile, "Katalogdateien aktualisieren")
        try:
            items = self.catalog.installed(profile)
        except CatalogError as exc:
            raise DashboardBridgeError(str(exc)) from exc
        matches = [
            item for item in items
            if item.get("source") == source
            and item.get("kind") == kind
            and str(item.get("project_id") or "") == project_id
            and item.get("path") == relative_path
        ]
        if len(matches) != 1:
            raise DashboardBridgeError("Der ausgewählte Eintrag ist nicht eindeutig katalogverwaltet; es wurde nichts geändert.")

        if kind == "mod":
            updater = SafeModUpdater(self.manager, self.catalog)
            if params.get("prerelease_token") is not None:
                prepared = self._consume_catalog_prerelease(
                    params,
                    operation="update-mod",
                    profile=profile,
                    source=source,
                    kind=kind,
                    project_id=project_id,
                    path=relative_path,
                )
            else:
                try:
                    prepared = updater.prepare(
                        profile,
                        allow_beta=True,
                        allow_alpha=True,
                        only_path=relative_path,
                        progress=lambda message: self._progress({"phase": message}),
                    )
                except (CatalogError, ModUpdateError) as exc:
                    raise DashboardBridgeError(str(exc)) from exc
                if prepared.candidates and prepared.candidates[0].plan.release_channel in {"beta", "alpha"}:
                    candidate = prepared.candidates[0]
                    approval = self._stage_catalog_prerelease(
                        operation="update-mod",
                        profile=profile,
                        source=source,
                        kind=kind,
                        project_id=project_id,
                        path=relative_path,
                        plan=candidate.plan,
                        payload=prepared,
                    )
                    return {
                        "confirmation_required": True,
                        "prerelease_token": approval,
                        "stable_available": False,
                        "release_channel": candidate.plan.release_channel,
                        "project_title": candidate.plan.project_title,
                        "old_version": str(candidate.record.get("file_version") or "unbekannt"),
                        "new_version": candidate.plan.file_version,
                        "path": candidate.new_path,
                        "required_dependencies": list(candidate.plan.required_dependencies),
                    }
            selected_records = [item for item in prepared.mod_records if item.get("path") == relative_path]
            if (
                len(selected_records) != 1
                or selected_records[0].get("source") != source
                or str(selected_records[0].get("project_id") or "") != project_id
            ):
                raise DashboardBridgeError("Der Mod-Eintrag hat sich während der Update-Prüfung geändert; lade die Bibliothek neu.")
            if not prepared.candidates:
                skipped = prepared.skipped[0] if prepared.skipped else None
                return {
                    "updated": False,
                    "status": skipped.status if skipped else "aktuell",
                    "old_version": skipped.old_version if skipped else str(selected_records[0].get("file_version") or "unbekannt"),
                    "new_version": skipped.new_version if skipped else str(selected_records[0].get("file_version") or "unbekannt"),
                    "path": relative_path,
                    "detail": skipped.detail if skipped else "Es ist kein Update verfügbar.",
                    "required_dependencies": [],
                }
            if len(prepared.candidates) != 1:
                raise DashboardBridgeError("Für diesen Mod wurde kein eindeutiger Einzelupdateplan erstellt.")
            candidate = prepared.candidates[0]
            if candidate.plan.source != source or candidate.plan.project_id != project_id:
                raise DashboardBridgeError("Der Katalog lieferte für diesen Mod eine unerwartete Projektidentität.")
            try:
                report = updater.apply(
                    profile,
                    prepared,
                    require_stopped=True,
                    progress=lambda message: self._progress({"phase": message}),
                )
            except (ManagerError, ModUpdateError, SystemdError) as exc:
                raise DashboardBridgeError(str(exc)) from exc
            outcome = report.outcomes[0] if report.outcomes else None
            return {
                "updated": bool(outcome and outcome.status == "aktualisiert"),
                "status": outcome.status if outcome else "unbekannt",
                "project_title": candidate.plan.project_title,
                "old_version": str(candidate.record.get("file_version") or "unbekannt"),
                "new_version": candidate.plan.file_version,
                "release_channel": candidate.plan.release_channel,
                "path": candidate.new_path,
                "backup_path": str(report.backup_dir) if report.backup_dir else None,
                "transaction_id": report.transaction_id,
                "detail": outcome.detail if outcome else report.fatal_error,
                "required_dependencies": list(candidate.plan.required_dependencies),
            }

        if params.get("prerelease_token") is not None:
            plan = self._consume_catalog_prerelease(
                params,
                operation="update-datapack",
                profile=profile,
                source=source,
                kind=kind,
                project_id=project_id,
                path=relative_path,
            )
        else:
            try:
                plan = self.catalog.prepare_install(source, "datapack", project_id, profile)
            except NoCompatibleVersionError as stable_error:
                try:
                    plan = self.catalog.prepare_install(
                        source,
                        "datapack",
                        project_id,
                        profile,
                        include_beta=True,
                        include_alpha=True,
                    )
                except NoCompatibleVersionError as fallback_error:
                    raise DashboardBridgeError(str(fallback_error)) from stable_error
            if plan.release_channel in {"beta", "alpha"}:
                approval = self._stage_catalog_prerelease(
                    operation="update-datapack",
                    profile=profile,
                    source=source,
                    kind=kind,
                    project_id=project_id,
                    path=relative_path,
                    plan=plan,
                    payload=plan,
                )
                return {
                    "confirmation_required": True,
                    "prerelease_token": approval,
                    "stable_available": False,
                    "release_channel": plan.release_channel,
                    "project_title": plan.project_title,
                    "old_version": str(matches[0].get("file_version") or "unbekannt"),
                    "new_version": plan.file_version,
                    "path": relative_path,
                    "required_dependencies": list(plan.required_dependencies),
                }

        if not isinstance(plan, InstallPlan):
            raise DashboardBridgeError("Der Datapack-Updateplan ist ungültig.")
        try:
            with mod_update_lock(profile):
                self._require_stopped(profile, "Katalogdateien aktualisieren")
                result = self.catalog.update_datapack(
                    profile,
                    source,
                    project_id,
                    relative_path,
                    allow_beta=plan.release_channel == "beta",
                    allow_alpha=plan.release_channel == "alpha",
                    plan=plan,
                    progress=lambda received, total: self._progress({
                        "phase": "Datapack-Update herunterladen",
                        "file": relative_path.rsplit("/", 1)[-1],
                        "received": received,
                        "total": total,
                    }),
                )
        except (CatalogError, ManagerError, SystemdError) as exc:
            raise DashboardBridgeError(str(exc)) from exc
        return {
            **result,
            "project_title": matches[0].get("project_title", project_id),
            "release_channel": plan.release_channel,
        }

    def _files_request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        profile = self._profile(params)
        files = self._file_manager(profile)
        path_value = params.get("path", "")
        if method == "files.list":
            return files.list_directory(path_value)
        if method == "files.trash.list":
            return files.list_trash()
        if method == "files.read":
            return files.read_text(path_value)
        if method == "files.write":
            content = params.get("content")
            if not isinstance(content, str):
                raise DashboardBridgeError("Der Dateitext ist ungültig.")
            with mod_update_lock(profile):
                self._require_stopped(profile, "Datei bearbeiten")
                return files.write_text(path_value, content, params.get("expected_sha256"))
        if method == "files.mkdir":
            with mod_update_lock(profile):
                self._require_stopped(profile, "Ordner anlegen")
                return files.make_directory(path_value)
        if method == "files.rename":
            with mod_update_lock(profile):
                self._require_stopped(profile, "Datei verschieben")
                return files.rename(path_value, params.get("destination"))
        if method == "files.delete":
            with mod_update_lock(profile):
                self._require_stopped(profile, "Datei löschen")
                return files.delete(path_value, confirmed=params.get("confirmed") is True)
        if method == "files.restore":
            with mod_update_lock(profile):
                self._require_stopped(profile, "Datei wiederherstellen")
                return files.restore(params.get("trash_id"), confirmed=params.get("confirmed") is True)
        if method == "files.upload.begin":
            self._require_stopped(profile, "Datei hochladen")
            return files.upload_begin(path_value, params.get("size"), params.get("sha256"), overwrite=params.get("overwrite", False))
        if method == "files.upload.chunk":
            return files.upload_chunk(params.get("upload_id"), params.get("offset"), params.get("data"))
        if method == "files.upload.finish":
            with mod_update_lock(profile):
                self._require_stopped(profile, "Datei-Upload abschließen")
                return files.upload_finish(params.get("upload_id"))
        if method == "files.upload.cancel":
            return files.upload_cancel(params.get("upload_id"))
        if method == "files.download.begin":
            return files.download_begin(path_value)
        if method == "files.download.chunk":
            return files.download_chunk(params.get("download_id"), params.get("offset"), params.get("size"))
        if method == "files.download.finish":
            return files.download_finish(params.get("download_id"))
        raise DashboardBridgeError(f"Unbekannte Dateifunktion: {method}")

    def serve(self, reader: TextIO, writer: TextIO) -> int:
        self._writer = writer
        try:
            while True:
                line = reader.readline(MAX_REQUEST_BYTES + 1)
                if not line:
                    return 0
                if len(line.encode("utf-8", errors="replace")) > MAX_REQUEST_BYTES:
                    self._write(writer, {"id": None, "ok": False, "error": {"code": "request_too_large", "message": "Dashboard-Anfrage überschreitet die zulässige Größe."}})
                    continue
                request_id: str | int | None = None
                try:
                    request = json.loads(line)
                    if not isinstance(request, dict):
                        raise DashboardBridgeError("Dashboard-Anfrage muss ein JSON-Objekt sein.")
                    request_id = request.get("id")
                    if isinstance(request_id, bool) or not isinstance(request_id, (str, int)):
                        raise DashboardBridgeError("Dashboard-Anfrage benötigt eine gültige Kennung.")
                    method = request.get("method")
                    params = request.get("params", {})
                    if not isinstance(method, str) or not re.fullmatch(r"[a-z][a-z0-9_.]{0,80}", method):
                        raise DashboardBridgeError("Dashboard-Anfrage enthält keine gültige Funktion.")
                    if not isinstance(params, dict):
                        raise DashboardBridgeError("Dashboard-Parameter müssen ein JSON-Objekt sein.")
                    self._request_id = request_id
                    result = self.handle(method, params)
                    self._write(writer, {"id": request_id, "ok": True, "result": result})
                except json.JSONDecodeError as exc:
                    self._write(writer, {"id": request_id, "ok": False, "error": {"code": "invalid_json", "message": f"Ungültiges JSON (Zeile {exc.lineno}, Spalte {exc.colno})."}})
                except (DashboardBridgeError, DashboardFileError, CatalogError, ConfigError, ManagerError, SystemdError, OSError, ValueError, TypeError) as exc:
                    self._write(writer, {"id": request_id, "ok": False, "error": {"code": type(exc).__name__, "message": str(exc)}})
                    print(f"dashboard-bridge request failed: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
                except Exception as exc:
                    self._write(writer, {"id": request_id, "ok": False, "error": {"code": "internal_error", "message": "Dashboard-Anfrage fehlgeschlagen. Details stehen im MCSC-Serverlog."}})
                    print(f"dashboard-bridge internal error: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
                finally:
                    self._request_id = None
        finally:
            self.close()


def serve_stdio() -> int:
    """Run the bridge over the authenticated SSH process's stdin/stdout; no network port is opened."""
    return DashboardBridge().serve(sys.stdin, sys.stdout)
