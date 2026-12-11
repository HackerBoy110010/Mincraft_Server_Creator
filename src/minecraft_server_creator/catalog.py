from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import tempfile
import uuid
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlparse
from urllib.request import Request, urlopen
import zipfile
import zlib

from .minecraft import USER_AGENT, download_file
from .models import ServerProfile
from .properties import read_properties

MODRINTH_API = "https://api.modrinth.com/v2"
CURSEFORGE_API = "https://api.curseforge.com/v1"
CURSEFORGE_GAME_ID = 432
CURSEFORGE_MOD_CLASS = 6
CURSEFORGE_PLUGIN_CLASS = 5
CURSEFORGE_LOADERS = {"forge": 1, "fabric": 4, "neoforge": 6}
CURSEFORGE_PROJECT_PATHS = {"mod": "mc-mods", "plugin": "bukkit-plugins", "datapack": "data-packs"}


class CatalogError(RuntimeError):
    """Raised when a catalogue result cannot be safely searched or installed."""


class NoCompatibleVersionError(CatalogError):
    """Raised when a project has no version for the selected game and loader."""


@dataclass(frozen=True)
class CatalogProject:
    source: str
    kind: str
    project_id: str
    slug: str
    title: str
    summary: str
    downloads: int
    url: str


@dataclass(frozen=True)
class InstallPlan:
    source: str
    kind: str
    project_id: str
    project_slug: str
    project_title: str
    project_url: str
    file_name: str
    file_version: str
    download_url: str
    checksum: str
    algorithm: str
    required_dependencies: tuple[str, ...]
    minecraft_version: str
    release_channel: str = "release"
    client_side: str | None = None
    server_side: str | None = None
    required_dependency_project_ids: tuple[str, ...] = ()


SERVER_ENVIRONMENTS = frozenset(
    {
        "client_and_server",
        "client_only_server_optional",
        "server_only",
        "server_only_client_optional",
        "dedicated_server_only",
        "client_or_server",
        "client_or_server_prefers_both",
    }
)


def _allowed_profile_loader(profile: ServerProfile, kind: str) -> tuple[str, ...]:
    if kind not in {"mod", "plugin", "datapack"}:
        raise CatalogError("Der Katalog unterstützt nur Mods, Plugins und Datapacks.")
    if kind == "datapack":
        return ("datapack",)
    if kind == "plugin":
        if profile.server_type != "arclight":
            raise CatalogError("Plugins können hier nur auf Arclight-Profilen installiert werden.")
        # Arclight documents Bukkit/Spigot support, but not Paper's extended API.
        # Only those loaders are included to avoid presenting Paper-only files as compatible.
        return ("bukkit", "spigot")
    if profile.server_type == "vanilla":
        raise CatalogError("Vanilla unterstützt keine Loader-Mods. Wähle Fabric, Forge, NeoForge oder Arclight.")
    loader = profile.loader_family if profile.server_type == "arclight" else profile.server_type
    if loader not in {"fabric", "forge", "neoforge"}:
        raise CatalogError("Für dieses Serverprofil ist kein kompatibler Mod-Loader gespeichert.")
    return (loader,)


def _request_json(url: str, host: str, *, api_key: str | None = None) -> Any:
    parsed = urlparse(url)
    if (
        parsed.scheme != "https"
        or parsed.hostname != host
        or parsed.port not in (None, 443)
        or parsed.username is not None
        or parsed.password is not None
    ):
        raise CatalogError(f"Kataloganfragen dürfen nur über HTTPS an {host} gesendet werden.")
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if api_key:
        headers["x-api-key"] = api_key
    request = Request(url, headers=headers)
    try:
        with urlopen(request, timeout=30.0) as response:
            content = response.read(10_000_001)
        if len(content) > 10_000_000:
            raise CatalogError(f"Die Antwort von {host} überschreitet die zulässige Größe.")
        return json.loads(content.decode("utf-8"))
    except CatalogError:
        raise
    except HTTPError as exc:
        if host == "api.curseforge.com" and exc.code in {401, 403}:
            raise CatalogError(
                f"CurseForge hat die Anfrage abgelehnt (HTTP {exc.code}). Prüfe den API-Schlüssel in CURSEFORGE_API_KEY."
            ) from exc
        raise CatalogError(f"Der Katalog {host} antwortete mit HTTP {exc.code}.") from exc
    except (URLError, TimeoutError, OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise CatalogError(f"Katalogdaten konnten nicht von {host} geladen werden: {exc}") from exc


def _safe_filename(filename: Any, *, extension: str = ".jar") -> str:
    if not isinstance(filename, str) or not filename or len(filename) > 240:
        raise CatalogError("Der Katalog lieferte keinen gültigen Dateinamen.")
    windows_device = filename.split(".", 1)[0].upper() in {
        "CON", "PRN", "AUX", "NUL", *(f"COM{n}" for n in range(1, 10)), *(f"LPT{n}" for n in range(1, 10))
    }
    if (
        filename in {".", ".."}
        or Path(filename).name != filename
        or "/" in filename
        or "\\" in filename
        or any(char in filename for char in '<>:"|?*')
        or filename.endswith((".", " "))
        or any(ord(char) < 32 or ord(char) == 127 for char in filename)
        or windows_device
        or not filename.lower().endswith(extension.lower())
    ):
        raise CatalogError(f"Es werden nur sichere, portable Dateinamen mit Endung {extension} ohne Pfadbestandteile akzeptiert.")
    return filename


def _validate_download_url(source: str, url: Any) -> str:
    if not isinstance(url, str):
        raise CatalogError("Der Katalog lieferte keine Download-URL.")
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    try:
        port = parsed.port
    except ValueError as exc:
        raise CatalogError("Die Download-URL enthält einen ungültigen Port.") from exc
    if (
        parsed.scheme != "https"
        or port not in (None, 443)
        or parsed.username is not None
        or parsed.password is not None
    ):
        raise CatalogError("Katalogdownloads müssen über eine sichere HTTPS-Adresse erfolgen.")
    if source == "modrinth" and host != "cdn.modrinth.com":
        raise CatalogError("Modrinth-Dateien werden nur von cdn.modrinth.com akzeptiert.")
    if source == "curseforge" and not host.endswith(".forgecdn.net"):
        raise CatalogError("CurseForge-Dateien werden nur von forgecdn.net akzeptiert.")
    if source not in {"modrinth", "curseforge"}:
        raise CatalogError("Unbekannte Downloadquelle.")
    return url


def _checksum(hashes: Any, *, source: str) -> tuple[str, str]:
    if source == "modrinth":
        if isinstance(hashes, dict):
            for algorithm in ("sha512", "sha1"):
                value = hashes.get(algorithm)
                if isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]+", value):
                    expected = 128 if algorithm == "sha512" else 40
                    if len(value) == expected:
                        return value.lower(), algorithm
    elif source == "curseforge" and isinstance(hashes, list):
        # CurseForge FileHash algo: 1 = SHA-1; 2 = MD5. Prefer the stronger SHA-1.
        by_algorithm = {1: ("sha1", 40), 2: ("md5", 32)}
        available: dict[str, str] = {}
        for item in hashes:
            if not isinstance(item, dict):
                continue
            spec = by_algorithm.get(item.get("algo"))
            value = item.get("value")
            if spec and isinstance(value, str) and len(value) == spec[1] and re.fullmatch(r"[0-9a-fA-F]+", value):
                available[spec[0]] = value.lower()
        for algorithm in ("sha1", "md5"):
            if algorithm in available:
                return available[algorithm], algorithm
    raise CatalogError("Für diese Datei fehlt eine unterstützte kryptografische Prüfsumme; Download abgebrochen.")


def _hash_file(path: Path, algorithm: str) -> str:
    try:
        digest = hashlib.new(algorithm)
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
    except (OSError, ValueError) as exc:
        raise CatalogError(f"Datei kann nicht sicher gehasht werden: {exc}") from exc
    return digest.hexdigest().lower()


def _atomic_copy(source: Path, destination: Path) -> None:
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile("wb", dir=destination.parent, prefix=f".{destination.name}.", suffix=".part", delete=False) as stream:
            temporary = Path(stream.name)
            with source.open("rb") as original:
                shutil.copyfileobj(original, stream, length=1024 * 1024)
            stream.flush()
            os.fsync(stream.fileno())
        if os.name != "nt":
            os.chmod(temporary, 0o600)
        os.replace(temporary, destination)
    except OSError as exc:
        raise CatalogError(f"Sicherung konnte nicht atomar wiederhergestellt werden: {exc}") from exc
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile("wb", dir=path.parent, prefix=f".{path.name}.", suffix=".tmp", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if os.name != "nt":
            os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    except OSError as exc:
        raise CatalogError(f"Installationsliste konnte nicht atomar wiederhergestellt werden: {exc}") from exc
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _query_url(base: str, route: str, params: dict[str, Any]) -> str:
    return f"{base}{route}?{urlencode(params)}"


def _validate_datapack_archive(path: Path) -> None:
    try:
        with zipfile.ZipFile(path) as archive:
            try:
                metadata = archive.getinfo("pack.mcmeta")
            except KeyError as exc:
                raise CatalogError("Das Datapack-ZIP braucht pack.mcmeta direkt im Stammverzeichnis.") from exc
            if metadata.file_size > 1_000_000:
                raise CatalogError("pack.mcmeta überschreitet die zulässige Größe.")
            with archive.open(metadata) as stream:
                raw = stream.read(1_000_001)
            if len(raw) > 1_000_000:
                raise CatalogError("pack.mcmeta überschreitet die zulässige Größe.")
            document = json.loads(raw.decode("utf-8"))
    except CatalogError:
        raise
    except (
        OSError,
        UnicodeError,
        json.JSONDecodeError,
        zipfile.BadZipFile,
        RuntimeError,
        EOFError,
        zlib.error,
        NotImplementedError,
    ) as exc:
        raise CatalogError(f"Das Datapack-ZIP oder pack.mcmeta ist ungültig: {exc}") from exc
    pack = document.get("pack") if isinstance(document, dict) else None
    if not isinstance(pack, dict):
        raise CatalogError("pack.mcmeta enthält keinen gültigen pack-Abschnitt.")
    pack_format = pack.get("pack_format")
    valid_format = isinstance(pack_format, int) and not isinstance(pack_format, bool) and pack_format > 0
    for field in ("min_format", "max_format"):
        value = pack.get(field)
        if isinstance(value, int) and not isinstance(value, bool) and value > 0:
            valid_format = True
        elif isinstance(value, list) and value and all(
            isinstance(part, int) and not isinstance(part, bool) and part >= 0 for part in value
        ) and any(part > 0 for part in value):
            valid_format = True
    if not valid_format:
        raise CatalogError("pack.mcmeta enthält keinen erkennbaren Datapack-Format-Eintrag.")


def _datapack_world_name(profile: ServerProfile) -> str:
    properties = read_properties(Path(profile.server_dir) / "server.properties")
    world_name = properties.get("level-name", "world").strip()
    device = world_name.split(".", 1)[0].upper() in {
        "CON", "PRN", "AUX", "NUL", *(f"COM{n}" for n in range(1, 10)), *(f"LPT{n}" for n in range(1, 10))
    }
    if (
        not world_name
        or len(world_name) > 120
        or world_name in {".", ".."}
        or Path(world_name).name != world_name
        or "/" in world_name
        or "\\" in world_name
        or any(char in world_name for char in '<>:"|?*')
        or any(ord(char) < 32 or ord(char) == 127 for char in world_name)
        or world_name.endswith((".", " "))
        or device
    ):
        raise CatalogError("level-name muss ein sicherer einzelner Weltordnername ohne Pfadbestandteile sein.")
    return world_name


def _datapack_target(profile: ServerProfile) -> tuple[str, Path]:
    root = Path(profile.server_dir).resolve()
    world_name = _datapack_world_name(profile)
    world_dir = root / world_name
    if world_dir.is_symlink():
        raise CatalogError("Der Weltordner darf kein symbolischer Link sein.")
    world_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if world_dir.resolve().parent != root:
        raise CatalogError("Der Weltordner liegt nicht sicher innerhalb des Serverprofils.")
    datapacks_dir = world_dir / "datapacks"
    if datapacks_dir.is_symlink():
        raise CatalogError("Der Datapack-Ordner darf kein symbolischer Link sein.")
    datapacks_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if datapacks_dir.resolve().parent != world_dir:
        raise CatalogError("Der Datapack-Ordner liegt nicht sicher innerhalb der Welt.")
    return f"{world_name}/datapacks", datapacks_dir


class ModrinthCatalog:
    def search(self, query: str, kind: str, profile: ServerProfile, limit: int) -> list[CatalogProject]:
        loaders = _allowed_profile_loader(profile, kind)
        facets: list[list[str]] = [
            [f"all_project_types:{kind}"],
            [f"versions:{profile.minecraft_version}"],
            [f"categories:{loader}" for loader in loaders],
        ]
        url = _query_url(
            f"{MODRINTH_API}/search",
            "",
            {
                "query": query,
                "facets": json.dumps(facets, separators=(",", ":")),
                "limit": str(limit),
                "index": "relevance",
            },
        )
        data = _request_json(url, "api.modrinth.com")
        if not isinstance(data, dict) or not isinstance(data.get("hits"), list):
            raise CatalogError("Modrinth lieferte ein unerwartetes Suchergebnis.")
        projects: list[CatalogProject] = []
        for hit in data["hits"]:
            if not isinstance(hit, dict):
                continue
            project_types = hit.get("all_project_types")
            if not isinstance(project_types, list):
                project_types = [hit.get("project_type")]
            if kind not in project_types and hit.get("project_type") != kind:
                continue
            if kind != "datapack":
                environments = hit.get("environment")
                if not isinstance(environments, list) or not set(environments).intersection(SERVER_ENVIRONMENTS):
                    continue
            project_id = str(hit.get("project_id") or "")
            slug = str(hit.get("slug") or project_id)
            if not project_id:
                continue
            projects.append(
                CatalogProject(
                    "modrinth",
                    kind,
                    project_id,
                    slug,
                    str(hit.get("title") or slug),
                    str(hit.get("description") or ""),
                    int(hit.get("downloads") or 0),
                    f"https://modrinth.com/{kind}/{slug}",
                )
            )
        return projects

    def prepare_install(
        self,
        project_id: str,
        kind: str,
        profile: ServerProfile,
        *,
        include_beta: bool = False,
        include_alpha: bool = False,
        version_id: str | None = None,
    ) -> InstallPlan:
        loaders = _allowed_profile_loader(profile, kind)
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", project_id):
            raise CatalogError("Die Modrinth-Projekt-ID bzw. der Slug ist ungültig.")
        if version_id is not None and not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", version_id):
            raise CatalogError("Die Modrinth-Versions-ID ist ungültig.")
        project = _request_json(f"{MODRINTH_API}/project/{project_id}", "api.modrinth.com")
        if not isinstance(project, dict):
            raise CatalogError(f"Das angegebene Modrinth-Projekt ist kein {kind}.")
        project_type = project.get("project_type")
        # Modrinth may report plugins (and some datapack projects) through the
        # primary "mod" project type. The selected version's loader is authoritative.
        if kind == "plugin":
            allowed_project_types = {"mod", "plugin"}
        elif kind == "mod":
            # Multi-loader projects such as Chunky can be categorized as plugins
            # while also publishing genuine Fabric/Forge mod files. The version's
            # loader and server environment below remain authoritative.
            allowed_project_types = {"mod", "plugin"}
        else:
            allowed_project_types = {"mod", "datapack"}
        if project_type not in allowed_project_types:
            raise CatalogError(f"Das angegebene Modrinth-Projekt ist kein {kind}.")
        params = {
            "loaders": json.dumps(list(loaders), separators=(",", ":")),
            "game_versions": json.dumps([profile.minecraft_version], separators=(",", ":")),
            "include_changelog": "false",
        }
        versions_url = _query_url(f"{MODRINTH_API}/project/{project_id}/version", "", params)
        versions = _request_json(versions_url, "api.modrinth.com")
        if not isinstance(versions, list):
            raise CatalogError("Modrinth lieferte eine ungültige Versionsliste.")
        accepted_channels = ["release"]
        if include_beta:
            accepted_channels.append("beta")
        if include_alpha:
            accepted_channels.append("alpha")
        ordered_versions = [
            version
            for channel in accepted_channels
            for version in versions
            if isinstance(version, dict) and version.get("version_type") == channel
        ]
        for version in ordered_versions:
            if version_id is not None and version.get("id") != version_id:
                continue
            if version.get("status") not in {None, "listed"}:
                continue
            game_versions = version.get("game_versions")
            if not isinstance(game_versions, list) or profile.minecraft_version not in game_versions:
                continue
            loaders_data = version.get("loaders")
            if not isinstance(loaders_data, list):
                continue
            version_loaders = {str(item).lower() for item in loaders_data}
            if not version_loaders.intersection(loaders):
                continue
            if kind != "datapack" and version.get("environment") not in SERVER_ENVIRONMENTS:
                continue
            files = version.get("files")
            if not isinstance(files, list):
                continue
            extension = ".zip" if kind == "datapack" else ".jar"
            candidates = [
                item for item in files
                if isinstance(item, dict) and str(item.get("filename", "")).lower().endswith(extension)
            ]
            if not candidates:
                continue
            selected = next((item for item in candidates if item.get("primary") is True), candidates[0])
            filename = _safe_filename(selected.get("filename"), extension=extension)
            checksum, algorithm = _checksum(selected.get("hashes"), source="modrinth")
            project_slug = str(project.get("slug") or project_id)
            dependencies_data = version.get("dependencies")
            if not isinstance(dependencies_data, list):
                dependencies_data = []
            required_dependency_entries = [
                dependency
                for dependency in dependencies_data
                if isinstance(dependency, dict) and dependency.get("dependency_type") == "required"
            ]
            dependencies = tuple(
                str(dependency.get("project_id") or dependency.get("file_name") or dependency.get("version_id"))
                for dependency in required_dependency_entries
                if dependency.get("project_id") or dependency.get("file_name") or dependency.get("version_id")
            )
            dependency_project_ids = tuple(
                dict.fromkeys(
                    str(dependency["project_id"])
                    for dependency in required_dependency_entries
                    if isinstance(dependency.get("project_id"), str) and dependency["project_id"]
                )
            )
            client_side = project.get("client_side")
            server_side = project.get("server_side")
            return InstallPlan(
                "modrinth",
                kind,
                str(project.get("id") or project_id),
                project_slug,
                str(project.get("title") or project_slug),
                f"https://modrinth.com/{kind}/{project_slug}",
                filename,
                str(version.get("version_number") or version.get("name") or version.get("id") or "release"),
                _validate_download_url("modrinth", selected.get("url")),
                checksum,
                algorithm,
                dependencies,
                profile.minecraft_version,
                str(version.get("version_type")),
                client_side.lower() if isinstance(client_side, str) else None,
                server_side.lower() if isinstance(server_side, str) else None,
                dependency_project_ids,
            )
        channels = ["stabil"]
        if include_beta:
            channels.append("Beta")
        if include_alpha:
            channels.append("Alpha")
        channel_message = " oder ".join(channels)
        version_message = f" mit Versions-ID {version_id}" if version_id is not None else ""
        raise NoCompatibleVersionError(
            f"Für {project_id}{version_message} wurde keine passende serverfähige {kind}-Version "
            f"(Kanal: {channel_message}) für Minecraft {profile.minecraft_version} "
            f"und Loader {', '.join(loaders)} gefunden."
        )


class CurseForgeCatalog:
    def __init__(self, api_key: str) -> None:
        self.api_key = api_key

    @staticmethod
    def _loader_id(profile: ServerProfile, kind: str) -> int | None:
        if kind in {"plugin", "datapack"}:
            _allowed_profile_loader(profile, kind)
            return None
        loaders = _allowed_profile_loader(profile, kind)
        return CURSEFORGE_LOADERS[loaders[0]]

    def _datapack_scope(self) -> tuple[int, int | None]:
        result = _request_json(
            _query_url(f"{CURSEFORGE_API}/categories", "", {"gameId": CURSEFORGE_GAME_ID}),
            "api.curseforge.com",
            api_key=self.api_key,
        )
        categories = result.get("data") if isinstance(result, dict) else None
        if not isinstance(categories, list):
            raise CatalogError("CurseForge lieferte keine gültige Kategorienliste für Datapacks.")

        def is_datapack_category(category: dict[str, Any]) -> bool:
            names = (category.get("name"), category.get("slug"))
            normalized = {
                re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
                for value in names
                if isinstance(value, str)
            }
            return bool(normalized.intersection({"data-pack", "data-packs", "datapack", "datapacks"}))

        matches = [item for item in categories if isinstance(item, dict) and is_datapack_category(item)]
        if not matches:
            raise CatalogError("CurseForge meldet keine Data Packs-Kategorie; die Suche wurde sicherheitshalber abgebrochen.")
        matches.sort(key=lambda item: not bool(item.get("isClass")))
        category = matches[0]
        category_id = category.get("id")
        if not isinstance(category_id, int) or category_id <= 0:
            raise CatalogError("CurseForge lieferte eine ungültige ID für die Data Packs-Kategorie.")
        if category.get("isClass") is True:
            return category_id, None
        class_id = category.get("classId")
        if not isinstance(class_id, int) or class_id <= 0:
            raise CatalogError("CurseForge lieferte keine übergeordnete Klasse für die Data Packs-Kategorie.")
        return class_id, category_id

    @staticmethod
    def _matches_datapack_category(project: dict[str, Any], class_id: int, category_id: int | None) -> bool:
        if project.get("classId") != class_id:
            return False
        if category_id is None:
            return True
        categories = project.get("categories")
        return isinstance(categories, list) and any(
            isinstance(item, dict) and item.get("id") == category_id for item in categories
        )

    def search(self, query: str, kind: str, profile: ServerProfile, limit: int) -> list[CatalogProject]:
        loader_id = self._loader_id(profile, kind)
        datapack_scope = self._datapack_scope() if kind == "datapack" else None
        expected_class = datapack_scope[0] if datapack_scope else (
            CURSEFORGE_MOD_CLASS if kind == "mod" else CURSEFORGE_PLUGIN_CLASS
        )
        params: dict[str, Any] = {
            "gameId": CURSEFORGE_GAME_ID,
            "classId": expected_class,
            "gameVersion": profile.minecraft_version,
            "searchFilter": query,
            "sortField": 2,
            "sortOrder": "desc",
            "pageSize": limit,
            "index": 0,
        }
        if datapack_scope is not None and datapack_scope[1] is not None:
            params["categoryId"] = datapack_scope[1]
        if loader_id is not None:
            params["modLoaderType"] = loader_id
        url = _query_url(f"{CURSEFORGE_API}/mods/search", "", params)
        data = _request_json(url, "api.curseforge.com", api_key=self.api_key)
        if not isinstance(data, dict) or not isinstance(data.get("data"), list):
            raise CatalogError("CurseForge lieferte ein unerwartetes Suchergebnis.")
        projects: list[CatalogProject] = []
        for hit in data["data"]:
            if not isinstance(hit, dict) or hit.get("classId") != expected_class:
                continue
            if datapack_scope is not None and not self._matches_datapack_category(hit, *datapack_scope):
                continue
            project_id = str(hit.get("id") or "")
            slug = str(hit.get("slug") or project_id)
            if not project_id:
                continue
            links = hit.get("links") if isinstance(hit.get("links"), dict) else {}
            projects.append(
                CatalogProject(
                    "curseforge",
                    kind,
                    project_id,
                    slug,
                    str(hit.get("name") or slug),
                    str(hit.get("summary") or ""),
                    int(hit.get("downloadCount") or 0),
                    str(links.get("websiteUrl") or f"https://www.curseforge.com/minecraft/{CURSEFORGE_PROJECT_PATHS[kind]}/{slug}"),
                )
            )
        return projects

    def prepare_install(
        self,
        project_id: str,
        kind: str,
        profile: ServerProfile,
        *,
        include_beta: bool = False,
        include_alpha: bool = False,
    ) -> InstallPlan:
        if not re.fullmatch(r"[0-9]{1,20}", project_id):
            raise CatalogError("CurseForge-Projekt-IDs müssen numerisch sein.")
        loader_id = self._loader_id(profile, kind)
        datapack_scope = self._datapack_scope() if kind == "datapack" else None
        expected_class = datapack_scope[0] if datapack_scope else (
            CURSEFORGE_MOD_CLASS if kind == "mod" else CURSEFORGE_PLUGIN_CLASS
        )
        mod_id = int(project_id)
        project_result = _request_json(f"{CURSEFORGE_API}/mods/{mod_id}", "api.curseforge.com", api_key=self.api_key)
        project = project_result.get("data") if isinstance(project_result, dict) else None
        if not isinstance(project, dict) or project.get("classId") != expected_class:
            raise CatalogError(f"Das angegebene CurseForge-Projekt ist kein {kind}.")
        if datapack_scope is not None and not self._matches_datapack_category(project, *datapack_scope):
            raise CatalogError(f"Das angegebene CurseForge-Projekt gehört nicht zur Data Packs-Kategorie.")
        extension = ".zip" if kind == "datapack" else ".jar"
        page_size = 50
        files: list[dict[str, Any]] = []
        offset = 0
        scan_complete = False

        def compatible_file(item: Any, release_type: int) -> bool:
            return (
                isinstance(item, dict)
                and item.get("releaseType") == release_type
                and item.get("isAvailable", True)
                and isinstance(item.get("gameVersions"), list)
                and profile.minecraft_version in item["gameVersions"]
                and str(item.get("fileName", "")).lower().endswith(extension)
            )

        # CurseForge pages file history. Continue past pages containing only
        # prereleases so an older compatible stable build still wins.
        for _page in range(100):
            params: dict[str, Any] = {
                "gameVersion": profile.minecraft_version,
                "pageSize": page_size,
                "index": offset,
            }
            if loader_id is not None:
                params["modLoaderType"] = loader_id
            files_url = _query_url(f"{CURSEFORGE_API}/mods/{mod_id}/files", "", params)
            file_result = _request_json(files_url, "api.curseforge.com", api_key=self.api_key)
            page_files = file_result.get("data") if isinstance(file_result, dict) else None
            if not isinstance(page_files, list):
                raise CatalogError("CurseForge lieferte eine ungültige Dateiliste.")
            files.extend(item for item in page_files if isinstance(item, dict))
            if any(compatible_file(item, 1) for item in page_files) or len(page_files) < page_size:
                scan_complete = True
                break
            offset += len(page_files)
        if not scan_complete:
            raise CatalogError("CurseForge-Dateiliste ist zu umfangreich, um einen stabilen Release sicher auszuschließen; es wurde keine Prerelease ausgewählt.")
        accepted_release_types = [(1, "release")]
        if include_beta:
            accepted_release_types.append((2, "beta"))
        if include_alpha:
            accepted_release_types.append((3, "alpha"))
        selected = None
        selected_channel = "release"
        for release_type, channel in accepted_release_types:
            matching_files = sorted(
                (
                    item for item in files
                    if isinstance(item, dict)
                    and item.get("releaseType") == release_type
                    and item.get("isAvailable", True)
                    and isinstance(item.get("gameVersions"), list)
                    and profile.minecraft_version in item["gameVersions"]
                    and str(item.get("fileName", "")).lower().endswith(extension)
                ),
                key=lambda item: str(item.get("fileDate") or ""),
                reverse=True,
            )
            if matching_files:
                selected = matching_files[0]
                selected_channel = channel
                break
        if selected is None:
            channels = ["stabil"]
            if include_beta:
                channels.append("Beta")
            if include_alpha:
                channels.append("Alpha")
            raise NoCompatibleVersionError(
                f"Für CurseForge-Projekt {project_id} wurde keine passende {extension.upper()}-Datei "
                f"(Kanal: {' oder '.join(channels)}) für Minecraft {profile.minecraft_version} gefunden."
            )
        filename = _safe_filename(selected.get("fileName"), extension=extension)
        download_url = selected.get("downloadUrl")
        if not download_url:
            file_id = selected.get("id")
            if not file_id:
                raise CatalogError("CurseForge lieferte weder Download-URL noch Datei-ID.")
            resolved_url = _request_json(
                f"{CURSEFORGE_API}/mods/{mod_id}/files/{int(file_id)}/download-url",
                "api.curseforge.com",
                api_key=self.api_key,
            )
            download_url = resolved_url.get("data") if isinstance(resolved_url, dict) else resolved_url
        checksum, algorithm = _checksum(selected.get("hashes"), source="curseforge")
        dependencies_data = selected.get("dependencies")
        if not isinstance(dependencies_data, list):
            dependencies_data = []
        dependencies = tuple(
            str(item.get("modId"))
            for item in dependencies_data
            if isinstance(item, dict)
            and item.get("relationType") == 3
            and item.get("modId") is not None
        )
        slug = str(project.get("slug") or project_id)
        project_links = project.get("links") if isinstance(project.get("links"), dict) else {}
        project_url = str(
            project_links.get("websiteUrl")
            or f"https://www.curseforge.com/minecraft/{CURSEFORGE_PROJECT_PATHS[kind]}/{slug}"
        )
        return InstallPlan(
            "curseforge",
            kind,
            str(project.get("id") or project_id),
            slug,
            str(project.get("name") or slug),
            project_url,
            filename,
            str(selected.get("displayName") or selected.get("fileName") or selected.get("id") or "release"),
            _validate_download_url("curseforge", download_url),
            checksum,
            algorithm,
            dependencies,
            profile.minecraft_version,
            selected_channel,
        )


class ContentCatalog:
    """Search Modrinth/CurseForge and safely install compatible content files."""

    def __init__(self, *, curseforge_api_key: str | None = None) -> None:
        self.modrinth = ModrinthCatalog()
        self.curseforge_api_key = curseforge_api_key if curseforge_api_key is not None else os.environ.get("CURSEFORGE_API_KEY")

    def _provider(self, source: str) -> Any:
        if source == "modrinth":
            return self.modrinth
        if source == "curseforge":
            if not self.curseforge_api_key:
                raise CatalogError(
                    "CurseForge benötigt einen API-Schlüssel. Setze CURSEFORGE_API_KEY in der Shell; "
                    "der Schlüssel wird nicht in der Serverkonfiguration gespeichert."
                )
            return CurseForgeCatalog(self.curseforge_api_key)
        raise CatalogError("Quelle muss 'modrinth' oder 'curseforge' sein.")

    def search(self, source: str, kind: str, query: str, profile: ServerProfile, *, limit: int = 10) -> list[CatalogProject]:
        if not query.strip():
            raise CatalogError("Gib einen Suchbegriff für den Katalog an.")
        if not 1 <= limit <= 50:
            raise CatalogError("Die Ergebniszahl muss zwischen 1 und 50 liegen.")
        return self._provider(source).search(query.strip(), kind, profile, limit)

    def prepare_install(
        self,
        source: str,
        kind: str,
        project_id: str,
        profile: ServerProfile,
        *,
        include_beta: bool = False,
        include_alpha: bool = False,
        version_id: str | None = None,
    ) -> InstallPlan:
        provider = self._provider(source)
        if version_id is not None and source != "modrinth":
            raise CatalogError("Feste Versions-IDs werden derzeit nur für Modrinth unterstützt.")
        if source == "modrinth":
            return provider.prepare_install(
                project_id.strip(),
                kind,
                profile,
                include_beta=include_beta,
                include_alpha=include_alpha,
                version_id=version_id,
            )
        return provider.prepare_install(
            project_id.strip(),
            kind,
            profile,
            include_beta=include_beta,
            include_alpha=include_alpha,
        )

    @staticmethod
    def destination(profile: ServerProfile, kind: str) -> str:
        _allowed_profile_loader(profile, kind)
        if kind == "datapack":
            return f"{_datapack_world_name(profile)}/datapacks"
        return "mods" if kind == "mod" else "plugins"

    def install(
        self,
        plan: InstallPlan,
        profile: ServerProfile,
        *,
        allow_beta: bool = False,
        allow_alpha: bool = False,
        progress: Callable[[int, int | None], None] | None = None,
    ) -> Path:
        if plan.minecraft_version != profile.minecraft_version:
            raise CatalogError("Die Installationsauswahl passt nicht mehr zur Minecraft-Version dieses Profils.")
        if plan.release_channel not in {"release", "beta", "alpha"}:
            raise CatalogError("Die Installationsauswahl enthält einen nicht unterstützten Veröffentlichungskanal.")
        if plan.release_channel == "beta" and not allow_beta:
            raise CatalogError("Beta-Dateien benötigen das ausdrückliche Opt-in allow_beta=True.")
        if plan.release_channel == "alpha" and not allow_alpha:
            raise CatalogError("Alpha-Dateien benötigen das ausdrückliche Opt-in allow_alpha=True.")
        _allowed_profile_loader(profile, plan.kind)
        if plan.source not in {"modrinth", "curseforge"}:
            raise CatalogError("Unbekannte Katalogquelle in der Installationsauswahl.")
        extension = ".zip" if plan.kind == "datapack" else ".jar"
        filename = _safe_filename(plan.file_name, extension=extension)
        download_url = _validate_download_url(plan.source, plan.download_url)
        supported_algorithms = {"sha512", "sha1"} if plan.source == "modrinth" else {"sha1", "md5"}
        if plan.algorithm not in supported_algorithms:
            raise CatalogError("Die Installationsauswahl enthält einen nicht unterstützten Prüfsummenalgorithmus.")
        digest, algorithm = _checksum(
            {plan.algorithm: plan.checksum} if plan.source == "modrinth" else [
                {"algo": 1 if plan.algorithm == "sha1" else 2, "value": plan.checksum}
            ],
            source=plan.source,
        )
        root = Path(profile.server_dir).resolve()
        if plan.kind == "datapack":
            folder_name, target_dir = _datapack_target(profile)
        else:
            folder_name = "mods" if plan.kind == "mod" else "plugins"
            target_dir = root / folder_name
            if target_dir.is_symlink():
                raise CatalogError(f"Der Zielordner {folder_name} darf kein symbolischer Link sein.")
            target_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            if target_dir.resolve().parent != root:
                raise CatalogError(f"Der Zielordner {folder_name} liegt nicht sicher innerhalb des Serverprofils.")
        relative_path = f"{folder_name}/{filename}"
        target = target_dir / filename
        if target.exists() or target.is_symlink():
            raise CatalogError(f"Die Datei existiert bereits und wird nicht überschrieben: {target}")
        config_dir = root / "config"
        if config_dir.is_symlink():
            raise CatalogError("Der Konfigurationsordner des Profils darf kein symbolischer Link sein.")
        config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        if config_dir.resolve().parent != root:
            raise CatalogError("Der Konfigurationsordner des Profils ist kein sicherer lokaler Ordner.")
        manifest_path = config_dir / "catalog-installed.json"
        if manifest_path.is_symlink():
            raise CatalogError("Die Katalog-Installationsliste darf kein symbolischer Link sein.")
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {"schema_version": 1, "files": []}
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            raise CatalogError(f"Die Katalog-Installationsliste ist beschädigt: {exc}") from exc
        if not isinstance(manifest, dict) or manifest.get("schema_version") != 1 or not isinstance(manifest.get("files"), list):
            raise CatalogError("Die Katalog-Installationsliste hat ein unbekanntes Format.")
        if any(item.get("path") == relative_path for item in manifest["files"] if isinstance(item, dict)):
            # A world reset or manual deletion can remove the archive while leaving its
            # manifest record behind. The target was verified absent above, so prune
            # stale entries instead of blocking a legitimate reinstall.
            manifest["files"] = [
                item for item in manifest["files"]
                if not isinstance(item, dict) or item.get("path") != relative_path
            ]
            self._write_manifest(manifest_path, manifest)
        try:
            if progress is None:
                download_file(download_url, target, checksum=digest, algorithm=algorithm, timeout=180.0)
            else:
                download_file(
                    download_url,
                    target,
                    checksum=digest,
                    algorithm=algorithm,
                    timeout=180.0,
                    progress=progress,
                )
            if not zipfile.is_zipfile(target):
                raise CatalogError("Die heruntergeladene Datei ist kein gültiges JAR/ZIP-Archiv.")
            if plan.kind == "datapack":
                _validate_datapack_archive(target)
            record = {
                "source": plan.source,
                "kind": plan.kind,
                "project_id": plan.project_id,
                "project_slug": plan.project_slug,
                "project_title": plan.project_title,
                "project_url": plan.project_url,
                "file_name": filename,
                "file_version": plan.file_version,
                "release_channel": plan.release_channel,
                "path": relative_path,
                "minecraft_version": profile.minecraft_version,
                "loader": "datapack" if plan.kind == "datapack" else (
                    profile.loader_family if profile.server_type == "arclight" else profile.server_type
                ),
                "checksum": digest,
                "algorithm": algorithm,
                "installed_at": datetime.now(timezone.utc).isoformat(),
                "required_dependencies": list(plan.required_dependencies),
            }
            manifest["files"].append(record)
            self._write_manifest(manifest_path, manifest)
        except Exception:
            try:
                target.unlink()
            except OSError:
                pass
            raise
        return target

    def update_datapack(
        self,
        profile: ServerProfile,
        source: str,
        project_id: str,
        relative_path: str,
        *,
        allow_beta: bool = False,
        allow_alpha: bool = False,
        plan: InstallPlan | None = None,
        progress: Callable[[int, int | None], None] | None = None,
    ) -> dict[str, Any]:
        """Safely replace one MCSC-managed datapack with a stable-first selected release."""
        if source not in {"modrinth", "curseforge"}:
            raise CatalogError("Die Katalogquelle des Datapacks ist ungültig.")
        if not isinstance(project_id, str) or not project_id or len(project_id) > 64:
            raise CatalogError("Die Projekt-ID des Datapacks ist ungültig.")
        if not isinstance(relative_path, str) or "\\" in relative_path or "\x00" in relative_path:
            raise CatalogError("Der Datapack-Pfad ist ungültig.")

        raw_root = Path(profile.server_dir).expanduser()
        if raw_root.is_symlink():
            raise CatalogError("Der Serverordner darf kein symbolischer Link sein.")
        try:
            root = raw_root.resolve(strict=True)
        except OSError as exc:
            raise CatalogError(f"Der Serverordner kann nicht sicher geöffnet werden: {exc}") from exc
        if not root.is_dir():
            raise CatalogError("Der Serverpfad ist kein Ordner.")

        config_dir = root / "config"
        manifest_path = config_dir / "catalog-installed.json"
        if config_dir.is_symlink() or manifest_path.is_symlink():
            raise CatalogError("Die Katalog-Installationsliste und ihr Ordner dürfen keine symbolischen Links sein.")
        try:
            manifest_before = manifest_path.read_bytes()
            manifest = json.loads(manifest_before.decode("utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            raise CatalogError(f"Die Katalog-Installationsliste kann nicht sicher gelesen werden: {exc}") from exc
        if not isinstance(manifest, dict) or manifest.get("schema_version") != 1 or not isinstance(manifest.get("files"), list):
            raise CatalogError("Die Katalog-Installationsliste hat ein unbekanntes Format.")
        if any(not isinstance(item, dict) for item in manifest["files"]):
            raise CatalogError("Die Katalog-Installationsliste enthält einen ungültigen Eintrag.")

        matches = [
            (index, item)
            for index, item in enumerate(manifest["files"])
            if item.get("kind") == "datapack"
            and item.get("source") == source
            and str(item.get("project_id") or "") == project_id
            and item.get("path") == relative_path
        ]
        if len(matches) != 1:
            raise CatalogError("Das ausgewählte Datapack ist nicht eindeutig katalogverwaltet und wurde nicht verändert.")
        record_index, record = matches[0]

        folder_name, target_dir = _datapack_target(profile)
        filename = _safe_filename(record.get("file_name"), extension=".zip")
        expected_path = f"{folder_name}/{filename}"
        if relative_path != expected_path or record.get("path") != expected_path:
            raise CatalogError("Der gespeicherte Datapack-Pfad passt nicht zum aktiven Weltordner.")
        target = target_dir / filename
        if target.is_symlink() or not target.is_file() or target.resolve().parent != target_dir.resolve():
            raise CatalogError("Die installierte Datapack-Datei fehlt oder ist kein sicherer regulärer Dateipfad.")

        old_algorithm = str(record.get("algorithm") or "")
        old_checksum_value = str(record.get("checksum") or "")
        old_hashes: Any
        if source == "modrinth":
            old_hashes = {old_algorithm: old_checksum_value}
        else:
            old_algo_id = 1 if old_algorithm == "sha1" else 2 if old_algorithm == "md5" else -1
            old_hashes = [{"algo": old_algo_id, "value": old_checksum_value}]
        old_checksum, old_algorithm = _checksum(old_hashes, source=source)
        if _hash_file(target, old_algorithm) != old_checksum:
            raise CatalogError(f"'{relative_path}' wurde seit der Kataloginstallation verändert; Update abgebrochen.")
        _validate_datapack_archive(target)
        old_sha256 = _hash_file(target, "sha256")
        old_version = str(record.get("file_version") or "unbekannt")

        if plan is None:
            plan = self.prepare_install(
                source,
                "datapack",
                project_id,
                profile,
                include_beta=allow_beta,
                include_alpha=allow_alpha,
            )
        if not isinstance(plan, InstallPlan):
            raise CatalogError("Der Datapack-Updateplan ist ungültig.")
        if plan.source != source or plan.kind != "datapack" or plan.project_id != project_id:
            raise CatalogError("Der Katalog lieferte für dieses Datapack eine unerwartete Projektidentität.")
        if plan.minecraft_version != profile.minecraft_version:
            raise CatalogError("Das Datapack-Update passt nicht mehr zur Minecraft-Version dieses Profils.")
        if plan.release_channel == "beta" and not allow_beta:
            raise CatalogError("Beta-Datapack-Updates benötigen ein ausdrückliches Opt-in.")
        if plan.release_channel == "alpha" and not allow_alpha:
            raise CatalogError("Alpha-Datapack-Updates benötigen ein ausdrückliches Opt-in.")
        if plan.release_channel not in {"release", "beta", "alpha"}:
            raise CatalogError("Der Datapack-Updateplan enthält einen unbekannten Veröffentlichungskanal.")
        _safe_filename(plan.file_name, extension=".zip")
        if source == "modrinth":
            new_hashes: Any = {plan.algorithm: plan.checksum}
        else:
            new_algo_id = 1 if plan.algorithm == "sha1" else 2 if plan.algorithm == "md5" else -1
            new_hashes = [{"algo": new_algo_id, "value": plan.checksum}]
        new_checksum, new_algorithm = _checksum(new_hashes, source=source)
        new_version = str(plan.file_version)
        if _hash_file(target, new_algorithm) == new_checksum:
            return {
                "updated": False,
                "status": "aktuell",
                "old_version": old_version,
                "new_version": new_version,
                "path": relative_path,
                "backup_path": None,
                "required_dependencies": list(plan.required_dependencies),
            }

        download_url = _validate_download_url(source, plan.download_url)
        stage_path = target_dir / f".mcsc-datapack-update-{uuid.uuid4().hex}.zip"
        try:
            download_file(
                download_url,
                stage_path,
                checksum=new_checksum,
                algorithm=new_algorithm,
                timeout=180.0,
                progress=progress,
            )
            if not zipfile.is_zipfile(stage_path):
                raise CatalogError("Die heruntergeladene Aktualisierung ist kein gültiges ZIP-Archiv.")
            _validate_datapack_archive(stage_path)

            backups_dir = root / "backups"
            if backups_dir.is_symlink():
                raise CatalogError("Der backups/-Ordner darf kein symbolischer Link sein.")
            backups_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            if backups_dir.resolve().parent != root:
                raise CatalogError("Der Backup-Ordner liegt außerhalb des Serverprofils.")
            update_root = backups_dir / "catalog-updates"
            if update_root.is_symlink():
                raise CatalogError("Der Katalog-Update-Backupordner darf kein symbolischer Link sein.")
            update_root.mkdir(mode=0o700, exist_ok=True)
            if update_root.resolve().parent != backups_dir.resolve():
                raise CatalogError("Der Katalog-Update-Backupordner liegt außerhalb von backups/.")
            if os.name != "nt":
                os.chmod(update_root, 0o700)
            transaction_dir = update_root / uuid.uuid4().hex
            transaction_dir.mkdir(mode=0o700)
            backup_path = transaction_dir / f"original-{filename}"
            try:
                shutil.copy2(target, backup_path, follow_symlinks=False)
                if os.name != "nt":
                    os.chmod(backup_path, 0o600)
            except OSError as exc:
                shutil.rmtree(transaction_dir, ignore_errors=True)
                raise CatalogError(f"Vorhandenes Datapack konnte nicht gesichert werden; nichts wurde geändert: {exc}") from exc
            if _hash_file(backup_path, "sha256") != old_sha256:
                shutil.rmtree(transaction_dir, ignore_errors=True)
                raise CatalogError("Die Datapack-Sicherung stimmt nicht mit dem Original überein; Update abgebrochen.")

            backup_relative = backup_path.relative_to(root).as_posix()
            metadata_path = transaction_dir / "transaction.json"
            metadata = {
                "schema_version": 1,
                "kind": "datapack",
                "source": source,
                "project_id": project_id,
                "project_title": str(record.get("project_title") or plan.project_title),
                "path": relative_path,
                "old_version": old_version,
                "new_version": new_version,
                "original_sha256": old_sha256,
                "backup_path": backup_relative,
                "status": "in_progress",
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
            self._write_manifest(metadata_path, metadata)

            updated_record = dict(record)
            updated_record.update(
                {
                    "project_slug": plan.project_slug,
                    "project_title": plan.project_title,
                    "project_url": plan.project_url,
                    # Keep the installed filename stable so a datapack's file/ ID is not renamed.
                    "file_name": filename,
                    "file_version": new_version,
                    "release_channel": plan.release_channel,
                    "path": relative_path,
                    "minecraft_version": profile.minecraft_version,
                    "loader": "datapack",
                    "checksum": new_checksum,
                    "algorithm": new_algorithm,
                    "installed_at": datetime.now(timezone.utc).isoformat(),
                    "required_dependencies": list(plan.required_dependencies),
                }
            )
            updated_manifest = dict(manifest)
            updated_files = list(manifest["files"])
            updated_files[record_index] = updated_record
            updated_manifest["files"] = updated_files

            try:
                if manifest_path.read_bytes() != manifest_before:
                    raise CatalogError("Die Katalog-Installationsliste hat sich während des Updates geändert.")
                if _hash_file(target, old_algorithm) != old_checksum:
                    raise CatalogError("Das vorhandene Datapack hat sich während des Updates geändert.")
                os.replace(stage_path, target)
                self._write_manifest(manifest_path, updated_manifest)
                metadata["status"] = "complete"
                metadata["completed_at"] = datetime.now(timezone.utc).isoformat()
                self._write_manifest(metadata_path, metadata)
            except Exception as exc:
                restore_errors: list[str] = []
                try:
                    _atomic_copy(backup_path, target)
                except Exception as restore_error:
                    restore_errors.append(str(restore_error))
                try:
                    _atomic_write_bytes(manifest_path, manifest_before)
                except Exception as restore_error:
                    restore_errors.append(str(restore_error))
                if restore_errors:
                    raise CatalogError(
                        f"Datapack-Update fehlgeschlagen ({exc}); automatische Wiederherstellung war nicht vollständig "
                        f"({'; '.join(restore_errors)}). Sicherung: {backup_relative}"
                    ) from exc
                raise CatalogError(
                    f"Datapack-Update fehlgeschlagen; alter Stand wurde wiederhergestellt: {exc}. Sicherung: {backup_relative}"
                ) from exc

            return {
                "updated": True,
                "status": "aktualisiert",
                "old_version": old_version,
                "new_version": new_version,
                "path": relative_path,
                "backup_path": backup_relative,
                "required_dependencies": list(plan.required_dependencies),
            }
        except CatalogError:
            raise
        except Exception as exc:
            raise CatalogError(f"Datapack-Update fehlgeschlagen: {exc}") from exc
        finally:
            stage_path.unlink(missing_ok=True)

    @staticmethod
    def _write_manifest(path: Path, data: dict[str, Any]) -> None:
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, prefix=".catalog-", suffix=".tmp", delete=False) as stream:
                temporary = Path(stream.name)
                json.dump(data, stream, ensure_ascii=False, indent=2)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(temporary, 0o600)
            os.replace(temporary, path)
        finally:
            if temporary and temporary.exists():
                try:
                    temporary.unlink()
                except OSError:
                    pass

    @staticmethod
    def installed(profile: ServerProfile) -> list[dict[str, Any]]:
        config_dir = Path(profile.server_dir) / "config"
        manifest_path = config_dir / "catalog-installed.json"
        if config_dir.is_symlink() or manifest_path.is_symlink():
            raise CatalogError("Die Katalog-Installationsliste und ihr Ordner dürfen keine symbolischen Links sein.")
        if not manifest_path.exists():
            return []
        try:
            data = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            raise CatalogError(f"Die Katalog-Installationsliste kann nicht gelesen werden: {exc}") from exc
        if not isinstance(data, dict) or data.get("schema_version") != 1 or not isinstance(data.get("files"), list):
            raise CatalogError("Die Katalog-Installationsliste hat ein unbekanntes Format.")
        return [item for item in data["files"] if isinstance(item, dict)]
