from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
import zipfile
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

from minecraft_server_creator.catalog import CatalogError, ContentCatalog, InstallPlan, NoCompatibleVersionError
from minecraft_server_creator.models import ServerProfile


def _profile(root: Path, server_type: str = "fabric", loader_family: str | None = None) -> ServerProfile:
    server_dir = root / "server"
    for folder in ("mods", "plugins", "config"):
        (server_dir / folder).mkdir(parents=True, exist_ok=True)
    return ServerProfile(
        id="profile1",
        name="Catalog test",
        slug="catalog-test",
        server_type=server_type,
        minecraft_version="1.21.1",
        java_major=21,
        server_dir=str(server_dir),
        loader_version="1.0.0" if server_type == "arclight" else None,
        loader_family=loader_family,
    )


def _write_zip(url, destination, **kwargs):
    target = Path(destination)
    with zipfile.ZipFile(target, "w") as archive:
        archive.writestr("META-INF/MANIFEST.MF", "Manifest-Version: 1.0\n")
    return target


def _write_datapack_zip(url, destination, **kwargs):
    target = Path(destination)
    with zipfile.ZipFile(target, "w") as archive:
        archive.writestr("pack.mcmeta", json.dumps({"pack": {"pack_format": 48, "description": "Test pack"}}))
        archive.writestr("data/example/function/test.mcfunction", "say hello\n")
    return target


def _datapack_bytes(description: str) -> bytes:
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as archive:
        archive.writestr("pack.mcmeta", json.dumps({"pack": {"pack_format": 48, "description": description}}))
        archive.writestr("data/example/function/test.mcfunction", f"say {description}\n")
    return stream.getvalue()


def _write_bytes_download(contents: bytes):
    def download(_url, destination, **kwargs):
        target = Path(destination)
        target.write_bytes(contents)
        progress = kwargs.get("progress")
        if progress:
            progress(len(contents), len(contents))
        return target
    return download


class ContentCatalogTests(unittest.TestCase):
    def test_modrinth_search_is_scoped_to_type_version_and_loader(self):
        response = {
            "hits": [
                {
                    "project_id": "abc123",
                    "slug": "example-mod",
                    "title": "Example Mod",
                    "description": "A server-side mod",
                    "downloads": 10,
                    "project_type": "mod",
                    "environment": ["client_and_server"],
                },
                {
                    "project_id": "client-only",
                    "slug": "client-only",
                    "title": "Client only",
                    "description": "Not server safe",
                    "downloads": 5,
                    "project_type": "mod",
                    "environment": ["client_only"],
                },
            ]
        }
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with patch("minecraft_server_creator.catalog._request_json", return_value=response) as request:
                projects = ContentCatalog().search("modrinth", "mod", "example", profile)
        self.assertEqual(len(projects), 1)
        self.assertEqual(projects[0].project_id, "abc123")
        self.assertEqual(projects[0].url, "https://modrinth.com/mod/example-mod")
        url = request.call_args.args[0]
        params = parse_qs(urlparse(url).query)
        self.assertEqual(json.loads(params["facets"][0]), [["all_project_types:mod"], ["versions:1.21.1"], ["categories:fabric"]])
        self.assertEqual(request.call_args.args[1], "api.modrinth.com")

    def test_modrinth_datapack_search_and_install_use_world_directory_and_zip_metadata(self):
        search_response = {
            "hits": [
                {
                    "project_id": "dp123",
                    "slug": "example-pack",
                    "title": "Example Pack",
                    "description": "A world datapack",
                    "downloads": 42,
                    "project_type": "datapack",
                    "all_project_types": ["datapack"],
                }
            ]
        }
        project = {"id": "dp123", "slug": "example-pack", "title": "Example Pack", "project_type": "datapack"}
        checksum = "e" * 128
        versions = [
            {
                "id": "pack-release",
                "version_number": "1.0.0",
                "version_type": "release",
                "status": "listed",
                "loaders": ["datapack"],
                "game_versions": ["1.21.1"],
                "files": [
                    {
                        "filename": "example-pack.zip",
                        "primary": True,
                        "url": "https://cdn.modrinth.com/data/dp123/example-pack.zip",
                        "hashes": {"sha512": checksum},
                    }
                ],
            }
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            (Path(profile.server_dir) / "server.properties").write_text("level-name=adventure_world\n", encoding="utf-8")
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog._request_json", return_value=search_response) as request:
                projects = catalog.search("modrinth", "datapack", "example", profile)
            self.assertEqual(projects[0].kind, "datapack")
            self.assertEqual(projects[0].url, "https://modrinth.com/datapack/example-pack")
            facets = json.loads(parse_qs(urlparse(request.call_args.args[0]).query)["facets"][0])
            self.assertEqual(facets, [["all_project_types:datapack"], ["versions:1.21.1"], ["categories:datapack"]])

            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                plan = catalog.prepare_install("modrinth", "datapack", "dp123", profile)
            self.assertEqual(plan.file_name, "example-pack.zip")
            self.assertEqual(catalog.destination(profile, "datapack"), "adventure_world/datapacks")
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_datapack_zip):
                installed = catalog.install(plan, profile)
            self.assertEqual(
                installed,
                Path(profile.server_dir).resolve() / "adventure_world" / "datapacks" / "example-pack.zip",
            )
            self.assertEqual(catalog.installed(profile)[0]["path"], "adventure_world/datapacks/example-pack.zip")

    def test_datapack_update_replaces_only_the_selected_archive_and_keeps_its_path(self):
        old_contents = _datapack_bytes("old")
        new_contents = _datapack_bytes("new")
        common = {
            "source": "modrinth",
            "kind": "datapack",
            "project_id": "dp123",
            "project_slug": "example-pack",
            "project_title": "Example Pack",
            "project_url": "https://modrinth.com/datapack/example-pack",
            "algorithm": "sha512",
            "required_dependencies": (),
            "minecraft_version": "1.21.1",
        }
        old_plan = InstallPlan(
            **common,
            file_name="example-pack.zip",
            file_version="1.0",
            download_url="https://cdn.modrinth.com/data/dp123/example-pack.zip",
            checksum=hashlib.sha512(old_contents).hexdigest(),
        )
        new_plan = InstallPlan(
            **common,
            file_name="example-pack-2.0.zip",
            file_version="2.0",
            download_url="https://cdn.modrinth.com/data/dp123/example-pack-2.0.zip",
            checksum=hashlib.sha512(new_contents).hexdigest(),
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_bytes_download(old_contents)):
                installed = catalog.install(old_plan, profile)
            relative_path = installed.relative_to(Path(profile.server_dir).resolve()).as_posix()
            progress: list[tuple[int, int | None]] = []
            with patch.object(catalog, "prepare_install", return_value=new_plan):
                with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_bytes_download(new_contents)):
                    result = catalog.update_datapack(
                        profile,
                        "modrinth",
                        "dp123",
                        relative_path,
                        progress=lambda received, total: progress.append((received, total)),
                    )

            self.assertTrue(result["updated"])
            self.assertEqual(result["old_version"], "1.0")
            self.assertEqual(result["new_version"], "2.0")
            self.assertEqual(result["path"], relative_path)
            self.assertEqual(installed.read_bytes(), new_contents)
            backup = Path(profile.server_dir) / str(result["backup_path"])
            self.assertEqual(backup.read_bytes(), old_contents)
            manifest_items = catalog.installed(profile)
            self.assertEqual(len(manifest_items), 1)
            self.assertEqual(manifest_items[0]["path"], relative_path)
            self.assertEqual(manifest_items[0]["file_name"], "example-pack.zip")
            self.assertEqual(manifest_items[0]["file_version"], "2.0")
            self.assertEqual(manifest_items[0]["checksum"], hashlib.sha512(new_contents).hexdigest())
            self.assertTrue(progress)
            self.assertFalse(list(installed.parent.glob(".mcsc-datapack-update-*.zip")))

    def test_datapack_update_is_noop_when_latest_release_has_identical_bytes(self):
        contents = _datapack_bytes("same")
        plan = InstallPlan(
            source="modrinth",
            kind="datapack",
            project_id="dp123",
            project_slug="example-pack",
            project_title="Example Pack",
            project_url="https://modrinth.com/datapack/example-pack",
            file_name="example-pack.zip",
            file_version="1.0",
            download_url="https://cdn.modrinth.com/data/dp123/example-pack.zip",
            checksum=hashlib.sha512(contents).hexdigest(),
            algorithm="sha512",
            required_dependencies=(),
            minecraft_version="1.21.1",
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_bytes_download(contents)):
                installed = catalog.install(plan, profile)
            with patch.object(catalog, "prepare_install", return_value=plan):
                with patch("minecraft_server_creator.catalog.download_file") as download:
                    result = catalog.update_datapack(
                        profile,
                        "modrinth",
                        "dp123",
                        installed.relative_to(Path(profile.server_dir).resolve()).as_posix(),
                    )
            self.assertFalse(result["updated"])
            self.assertEqual(result["status"], "aktuell")
            download.assert_not_called()
            self.assertFalse((Path(profile.server_dir) / "backups" / "catalog-updates").exists())

    def test_datapack_update_restores_archive_and_manifest_if_catalog_write_fails(self):
        old_contents = _datapack_bytes("old")
        new_contents = _datapack_bytes("new")
        common = {
            "source": "modrinth",
            "kind": "datapack",
            "project_id": "dp123",
            "project_slug": "example-pack",
            "project_title": "Example Pack",
            "project_url": "https://modrinth.com/datapack/example-pack",
            "algorithm": "sha512",
            "required_dependencies": (),
            "minecraft_version": "1.21.1",
        }
        old_plan = InstallPlan(
            **common,
            file_name="example-pack.zip",
            file_version="1.0",
            download_url="https://cdn.modrinth.com/data/dp123/example-pack.zip",
            checksum=hashlib.sha512(old_contents).hexdigest(),
        )
        new_plan = InstallPlan(
            **common,
            file_name="example-pack-2.0.zip",
            file_version="2.0",
            download_url="https://cdn.modrinth.com/data/dp123/example-pack-2.0.zip",
            checksum=hashlib.sha512(new_contents).hexdigest(),
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_bytes_download(old_contents)):
                installed = catalog.install(old_plan, profile)
            relative_path = installed.relative_to(Path(profile.server_dir).resolve()).as_posix()
            manifest_path = Path(profile.server_dir) / "config" / "catalog-installed.json"
            original_manifest = manifest_path.read_bytes()
            write_manifest = ContentCatalog._write_manifest

            def fail_catalog_write(path, data):
                if Path(path).name == "catalog-installed.json":
                    raise OSError("simulated manifest write failure")
                return write_manifest(path, data)

            with patch.object(catalog, "prepare_install", return_value=new_plan):
                with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_bytes_download(new_contents)):
                    with patch.object(ContentCatalog, "_write_manifest", side_effect=fail_catalog_write):
                        with self.assertRaisesRegex(CatalogError, "alter Stand wurde wiederhergestellt"):
                            catalog.update_datapack(profile, "modrinth", "dp123", relative_path)

            self.assertEqual(installed.read_bytes(), old_contents)
            self.assertEqual(manifest_path.read_bytes(), original_manifest)

    def test_datapack_update_refuses_a_manually_modified_archive(self):
        original = _datapack_bytes("catalogued")
        changed = _datapack_bytes("modified by hand")
        plan = InstallPlan(
            source="modrinth",
            kind="datapack",
            project_id="dp123",
            project_slug="example-pack",
            project_title="Example Pack",
            project_url="https://modrinth.com/datapack/example-pack",
            file_name="example-pack.zip",
            file_version="1.0",
            download_url="https://cdn.modrinth.com/data/dp123/example-pack.zip",
            checksum=hashlib.sha512(original).hexdigest(),
            algorithm="sha512",
            required_dependencies=(),
            minecraft_version="1.21.1",
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_bytes_download(original)):
                installed = catalog.install(plan, profile)
            installed.write_bytes(changed)
            with patch.object(catalog, "prepare_install", return_value=plan):
                with patch("minecraft_server_creator.catalog.download_file") as download:
                    with self.assertRaisesRegex(CatalogError, "wurde seit der Kataloginstallation verändert"):
                        catalog.update_datapack(
                            profile,
                            "modrinth",
                            "dp123",
                            installed.relative_to(Path(profile.server_dir).resolve()).as_posix(),
                        )
            download.assert_not_called()
            self.assertEqual(installed.read_bytes(), changed)

    def test_modrinth_plugin_search_uses_all_project_types_facet(self):
        response = {
            "hits": [
                {
                    "project_id": "plg123",
                    "slug": "example-plugin",
                    "title": "Example Plugin",
                    "project_type": "mod",
                    "all_project_types": ["mod", "plugin"],
                    "downloads": 20,
                    "environment": ["server_only"],
                }
            ]
        }
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp), server_type="arclight", loader_family="forge")
            with patch("minecraft_server_creator.catalog._request_json", return_value=response) as request:
                projects = ContentCatalog().search("modrinth", "plugin", "example", profile)
        self.assertEqual(projects[0].kind, "plugin")
        self.assertEqual(projects[0].url, "https://modrinth.com/plugin/example-plugin")
        facets = json.loads(parse_qs(urlparse(request.call_args.args[0]).query)["facets"][0])
        self.assertIn(["all_project_types:plugin"], facets)
        self.assertIn(["categories:bukkit", "categories:spigot"], facets)

    def test_modrinth_install_selects_latest_server_compatible_release_and_verifies_hash(self):
        checksum = "a" * 128
        project = {
            "id": "abc123",
            "slug": "example-mod",
            "title": "Example Mod",
            "project_type": "mod",
            "client_side": "optional",
            "server_side": "required",
        }
        versions = [
            {
                "id": "alpha1",
                "version_type": "alpha",
                "environment": "client_and_server",
                "loaders": ["fabric"],
                "game_versions": ["1.21.1"],
                "files": [],
            },
            {
                "id": "release2",
                "version_number": "2.0.0",
                "version_type": "release",
                "status": "listed",
                "environment": "client_and_server",
                "loaders": ["fabric"],
                "game_versions": ["1.21.1"],
                "dependencies": [{"dependency_type": "required", "project_id": "dependency1"}],
                "files": [
                    {
                        "filename": "example-mod-2.0.0.jar",
                        "primary": True,
                        "url": "https://cdn.modrinth.com/data/abc123/example-mod-2.0.0.jar",
                        "hashes": {"sha512": checksum},
                    }
                ],
            },
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                plan = catalog.prepare_install("modrinth", "mod", "abc123", profile)
            self.assertEqual(plan.file_version, "2.0.0")
            self.assertEqual(plan.required_dependencies, ("dependency1",))
            self.assertEqual(plan.required_dependency_project_ids, ("dependency1",))
            self.assertEqual((plan.client_side, plan.server_side), ("optional", "required"))
            def download_progress(_downloaded, _total):
                pass

            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_zip) as download:
                installed = catalog.install(plan, profile, progress=download_progress)
            self.assertEqual(installed, Path(profile.server_dir).resolve() / "mods" / "example-mod-2.0.0.jar")
            download.assert_called_once_with(
                plan.download_url,
                installed,
                checksum=checksum,
                algorithm="sha512",
                timeout=180.0,
                progress=download_progress,
            )
            manifest = catalog.installed(profile)
            self.assertEqual(manifest[0]["project_id"], "abc123")
            self.assertEqual(manifest[0]["required_dependencies"], ["dependency1"])

    def test_modrinth_accepts_plugin_classified_project_with_fabric_mod_version(self):
        project = {
            "id": "chunky-id",
            "slug": "chunky",
            "title": "Chunky",
            "project_type": "plugin",
            "client_side": "unsupported",
            "server_side": "required",
        }
        versions = [
            {
                "id": "fabric-release",
                "version_number": "1.5.0",
                "version_type": "release",
                "status": "listed",
                "environment": "server_only",
                "loaders": ["fabric"],
                "game_versions": ["1.21.1"],
                "files": [{
                    "filename": "chunky-fabric.jar",
                    "primary": True,
                    "url": "https://cdn.modrinth.com/data/chunky-id/chunky-fabric.jar",
                    "hashes": {"sha512": "a" * 128},
                }],
            }
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                plan = ContentCatalog().prepare_install("modrinth", "mod", "chunky-id", profile)
        self.assertEqual(plan.project_title, "Chunky")
        self.assertEqual(plan.kind, "mod")
        self.assertEqual(plan.client_side, "unsupported")
        self.assertEqual(plan.server_side, "required")

    def test_modrinth_accepts_plugin_loader_versions_for_mixed_project_type(self):
        project = {"id": "plg123", "slug": "example-plugin", "title": "Example Plugin", "project_type": "mod"}
        versions = [
            {
                "id": "plugin-release",
                "version_number": "1.2.0",
                "version_type": "release",
                "environment": "server_only",
                "loaders": ["spigot"],
                "game_versions": ["1.21.1"],
                "files": [
                    {
                        "filename": "example-plugin.jar",
                        "primary": True,
                        "url": "https://cdn.modrinth.com/data/plg123/example-plugin.jar",
                        "hashes": {"sha1": "a" * 40},
                    }
                ],
            }
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp), server_type="arclight", loader_family="forge")
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                plan = ContentCatalog().prepare_install("modrinth", "plugin", "plg123", profile)
        self.assertEqual(plan.kind, "plugin")
        self.assertEqual(plan.algorithm, "sha1")

    def test_modrinth_rejects_client_only_versions(self):
        project = {"id": "abc123", "slug": "client-only", "project_type": "mod"}
        versions = [
            {
                "version_type": "release",
                "environment": "client_only",
                "loaders": ["fabric"],
                "game_versions": ["1.21.1"],
                "files": [],
            }
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                with self.assertRaisesRegex(CatalogError, "serverfähige"):
                    ContentCatalog().prepare_install("modrinth", "mod", "abc123", profile)

    def test_mods_and_plugins_are_limited_to_compatible_server_types(self):
        with tempfile.TemporaryDirectory() as temp:
            vanilla = _profile(Path(temp), server_type="vanilla")
            with self.assertRaisesRegex(CatalogError, "Vanilla unterstützt keine Loader-Mods"):
                ContentCatalog().search("modrinth", "mod", "map", vanilla)
        with tempfile.TemporaryDirectory() as temp:
            fabric = _profile(Path(temp), server_type="fabric")
            with self.assertRaisesRegex(CatalogError, "nur auf Arclight"):
                ContentCatalog().search("modrinth", "plugin", "plugin", fabric)

    def test_curseforge_requires_api_key_only_for_its_provider(self):
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with self.assertRaisesRegex(CatalogError, "CURSEFORGE_API_KEY"):
                ContentCatalog(curseforge_api_key="").search("curseforge", "mod", "map", profile)
            self.assertEqual(ContentCatalog()._provider("modrinth").__class__.__name__, "ModrinthCatalog")

    def test_curseforge_search_uses_compatible_loader_and_api_key_header(self):
        response = {"data": [{"id": 222, "name": "Example", "slug": "example", "classId": 6}]}
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp), server_type="arclight", loader_family="neoforge")
            with patch("minecraft_server_creator.catalog._request_json", return_value=response) as request:
                projects = ContentCatalog(curseforge_api_key="test-secret").search(
                    "curseforge", "mod", "example", profile
                )
        self.assertEqual(projects[0].project_id, "222")
        params = parse_qs(urlparse(request.call_args.args[0]).query)
        self.assertEqual(params["classId"], ["6"])
        self.assertEqual(params["gameVersion"], ["1.21.1"])
        self.assertEqual(params["modLoaderType"], ["6"])
        self.assertEqual(request.call_args.kwargs["api_key"], "test-secret")

    def test_curseforge_datapack_category_is_discovered_from_api(self):
        category_response = {
            "data": [{"id": 8123, "name": "Data Packs", "slug": "data-packs", "isClass": False, "classId": 9876}]
        }
        search_response = {
            "data": [
                {
                    "id": 555,
                    "name": "Example Pack",
                    "slug": "example-pack",
                    "classId": 9876,
                    "categories": [{"id": 8123, "name": "Data Packs"}],
                }
            ]
        }
        project_response = {
            "data": {
                "id": 555,
                "name": "Example Pack",
                "slug": "example-pack",
                "classId": 9876,
                "categories": [{"id": 8123, "name": "Data Packs"}],
            }
        }
        files_response = {
            "data": [
                {
                    "id": 501,
                    "fileName": "example-pack.zip",
                    "displayName": "Example release",
                    "fileDate": "2026-09-10T00:00:00Z",
                    "releaseType": 1,
                    "isAvailable": True,
                    "gameVersions": ["1.21.1"],
                    "downloadUrl": "https://edge.forgecdn.net/files/50/1/example-pack.zip",
                    "hashes": [{"algo": 1, "value": "f" * 40}],
                }
            ]
        }
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            catalog = ContentCatalog(curseforge_api_key="secret")
            with patch(
                "minecraft_server_creator.catalog._request_json",
                side_effect=[category_response, search_response],
            ) as request:
                projects = catalog.search("curseforge", "datapack", "example", profile)
            self.assertEqual(projects[0].url, "https://www.curseforge.com/minecraft/data-packs/example-pack")
            params = parse_qs(urlparse(request.call_args.args[0]).query)
            self.assertEqual(params["classId"], ["9876"])
            self.assertEqual(params["categoryId"], ["8123"])
            self.assertNotIn("modLoaderType", params)

            with patch(
                "minecraft_server_creator.catalog._request_json",
                side_effect=[category_response, project_response, files_response],
            ) as request:
                plan = catalog.prepare_install("curseforge", "datapack", "555", profile)
            self.assertEqual(plan.file_name, "example-pack.zip")
            self.assertEqual(plan.project_url, "https://www.curseforge.com/minecraft/data-packs/example-pack")
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_datapack_zip):
                installed = catalog.install(plan, profile)
            self.assertEqual(installed, Path(profile.server_dir).resolve() / "world" / "datapacks" / "example-pack.zip")
            self.assertEqual(request.call_count, 3)
            self.assertIn("/categories?", request.call_args_list[0].args[0])
            self.assertIn("/mods/555/files?", request.call_args_list[2].args[0])

    def test_curseforge_install_chooses_latest_stable_file_and_sha1(self):
        project = {"data": {"id": 222, "name": "Example", "slug": "example", "classId": 6}}
        files = {
            "data": [
                {
                    "id": 2,
                    "fileName": "example-old.jar",
                    "displayName": "Older release",
                    "fileDate": "2026-01-01T00:00:00Z",
                    "releaseType": 1,
                    "isAvailable": True,
                    "gameVersions": ["1.21.1"],
                    "downloadUrl": "https://edge.forgecdn.net/files/2/example-old.jar",
                    "hashes": [{"algo": 1, "value": "b" * 40}],
                },
                {
                    "id": 3,
                    "fileName": "example-latest.jar",
                    "displayName": "Latest release",
                    "fileDate": "2026-09-01T00:00:00Z",
                    "releaseType": 1,
                    "isAvailable": True,
                    "gameVersions": ["1.21.1"],
                    "downloadUrl": "https://edge.forgecdn.net/files/3/example-latest.jar",
                    "hashes": [{"algo": 2, "value": "c" * 32}, {"algo": 1, "value": "d" * 40}],
                    "dependencies": [{"modId": 999, "relationType": 3}],
                },
                {
                    "id": 4,
                    "fileName": "example-beta.jar",
                    "displayName": "Beta",
                    "fileDate": "2026-10-01T00:00:00Z",
                    "releaseType": 2,
                    "isAvailable": True,
                    "gameVersions": ["1.21.1"],
                    "downloadUrl": "https://edge.forgecdn.net/files/4/example-beta.jar",
                    "hashes": [{"algo": 1, "value": "e" * 40}],
                },
            ]
        }
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp), server_type="forge")
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, files]) as request:
                plan = ContentCatalog(curseforge_api_key="secret").prepare_install(
                    "curseforge", "mod", "222", profile, include_beta=True, include_alpha=True
                )
        self.assertEqual(plan.file_name, "example-latest.jar")
        self.assertEqual(plan.release_channel, "release")
        self.assertEqual(plan.algorithm, "sha1")
        self.assertEqual(plan.checksum, "d" * 40)
        self.assertEqual(plan.required_dependencies, ("999",))
        self.assertEqual(request.call_count, 2)

    def test_curseforge_beta_fallback_precedes_alpha_when_no_stable_file_exists(self):
        project = {"data": {"id": 333, "name": "Example", "slug": "example", "classId": 6}}
        files = {
            "data": [
                {
                    "id": 3,
                    "fileName": "example-alpha.jar",
                    "displayName": "Alpha build",
                    "fileDate": "2026-10-01T00:00:00Z",
                    "releaseType": 3,
                    "isAvailable": True,
                    "gameVersions": ["1.21.1"],
                    "downloadUrl": "https://edge.forgecdn.net/files/3/example-alpha.jar",
                    "hashes": [{"algo": 1, "value": "a" * 40}],
                },
                {
                    "id": 2,
                    "fileName": "example-beta.jar",
                    "displayName": "Beta build",
                    "fileDate": "2026-09-01T00:00:00Z",
                    "releaseType": 2,
                    "isAvailable": True,
                    "gameVersions": ["1.21.1"],
                    "downloadUrl": "https://edge.forgecdn.net/files/2/example-beta.jar",
                    "hashes": [{"algo": 1, "value": "b" * 40}],
                },
            ]
        }
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp), server_type="forge")
            catalog = ContentCatalog(curseforge_api_key="secret")
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, files]):
                with self.assertRaisesRegex(NoCompatibleVersionError, "Kanal: stabil"):
                    catalog.prepare_install("curseforge", "mod", "333", profile)
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, files]):
                fallback = catalog.prepare_install(
                    "curseforge", "mod", "333", profile, include_beta=True, include_alpha=True
                )
        self.assertEqual(fallback.file_name, "example-beta.jar")
        self.assertEqual(fallback.release_channel, "beta")

    def test_curseforge_searches_past_prerelease_page_for_a_stable_release(self):
        project = {"data": {"id": 444, "name": "Example", "slug": "example", "classId": 6}}
        first_page = [
            {
                "id": index,
                "fileName": f"example-beta-{index}.jar",
                "fileDate": f"2026-10-{index % 28 + 1:02d}T00:00:00Z",
                "releaseType": 2,
                "isAvailable": True,
                "gameVersions": ["1.21.1"],
                "downloadUrl": f"https://edge.forgecdn.net/files/{index}/example-beta-{index}.jar",
                "hashes": [{"algo": 1, "value": "b" * 40}],
            }
            for index in range(50)
        ]
        stable_file = {
            "id": 500,
            "fileName": "example-stable.jar",
            "fileDate": "2026-01-01T00:00:00Z",
            "releaseType": 1,
            "isAvailable": True,
            "gameVersions": ["1.21.1"],
            "downloadUrl": "https://edge.forgecdn.net/files/500/example-stable.jar",
            "hashes": [{"algo": 1, "value": "c" * 40}],
        }
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp), server_type="forge")
            with patch(
                "minecraft_server_creator.catalog._request_json",
                side_effect=[project, {"data": first_page}, {"data": [stable_file]}],
            ) as request:
                plan = ContentCatalog(curseforge_api_key="secret").prepare_install(
                    "curseforge", "mod", "444", profile, include_beta=True
                )
        self.assertEqual(plan.file_name, "example-stable.jar")
        self.assertEqual(plan.release_channel, "release")
        self.assertEqual(request.call_count, 3)
        first_params = parse_qs(urlparse(request.call_args_list[1].args[0]).query)
        second_params = parse_qs(urlparse(request.call_args_list[2].args[0]).query)
        self.assertEqual(first_params["index"], ["0"])
        self.assertEqual(second_params["index"], ["50"])
        self.assertEqual(first_params["pageSize"], ["50"])

    def test_datapack_rejects_unsafe_world_name_before_download(self):
        plan = InstallPlan(
            "modrinth", "datapack", "id", "slug", "Pack", "https://modrinth.com/datapack/slug",
            "pack.zip", "1.0", "https://cdn.modrinth.com/pack.zip", "a" * 128, "sha512", (), "1.21.1"
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            (Path(profile.server_dir) / "server.properties").write_text("level-name=../outside\n", encoding="utf-8")
            with patch("minecraft_server_creator.catalog.download_file") as download:
                with self.assertRaisesRegex(CatalogError, "sicherer einzelner Weltordnername"):
                    ContentCatalog().install(plan, profile)
            download.assert_not_called()
            self.assertFalse((Path(temp) / "outside" / "datapacks").exists())

    def test_datapack_without_root_pack_metadata_is_removed(self):
        plan = InstallPlan(
            "modrinth", "datapack", "id", "slug", "Pack", "https://modrinth.com/datapack/slug",
            "pack.zip", "1.0", "https://cdn.modrinth.com/pack.zip", "a" * 128, "sha512", (), "1.21.1"
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_zip):
                with self.assertRaisesRegex(CatalogError, "pack.mcmeta direkt im Stammverzeichnis"):
                    ContentCatalog().install(plan, profile)
            self.assertFalse((Path(profile.server_dir) / "world" / "datapacks" / "pack.zip").exists())
            self.assertEqual(ContentCatalog.installed(profile), [])

    def test_unsafe_filename_and_untrusted_download_host_are_rejected(self):
        with self.assertRaisesRegex(CatalogError, "sichere, portable Dateinamen"):
            from minecraft_server_creator.catalog import _safe_filename
            _safe_filename("../../outside.jar")
        bad_plan = InstallPlan(
            "modrinth", "mod", "id", "slug", "Project", "https://modrinth.com/mod/slug",
            "file.jar", "1.0", "https://evil.example/file.jar", "a" * 128, "sha512", (), "1.21.1"
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with self.assertRaisesRegex(CatalogError, "cdn.modrinth.com"):
                ContentCatalog().install(bad_plan, profile)

    def test_stale_manifest_entry_does_not_block_reinstall_after_world_reset(self):
        plan = InstallPlan(
            "modrinth", "datapack", "dp123", "example-pack", "Example Pack",
            "https://modrinth.com/datapack/example-pack", "example-pack.zip", "2.0",
            "https://cdn.modrinth.com/data/dp123/example-pack.zip", "a" * 128, "sha512", (), "1.21.1"
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            manifest_path = Path(profile.server_dir) / "config" / "catalog-installed.json"
            manifest_path.write_text(
                json.dumps({
                    "schema_version": 1,
                    "files": [{"kind": "datapack", "path": "world/datapacks/example-pack.zip", "file_version": "1.0"}],
                }),
                encoding="utf-8",
            )
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_datapack_zip):
                installed = catalog.install(plan, profile)

            self.assertTrue(installed.is_file())
            records = catalog.installed(profile)
            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]["path"], "world/datapacks/example-pack.zip")
            self.assertEqual(records[0]["file_version"], "2.0")

    def test_existing_files_are_never_overwritten(self):
        plan = InstallPlan(
            "modrinth", "mod", "id", "slug", "Project", "https://modrinth.com/mod/slug",
            "file.jar", "1.0", "https://cdn.modrinth.com/file.jar", "a" * 128, "sha512", (), "1.21.1"
        )
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            target = Path(profile.server_dir) / "mods" / "file.jar"
            target.write_bytes(b"user file")
            with patch("minecraft_server_creator.catalog.download_file") as download:
                with self.assertRaisesRegex(CatalogError, "wird nicht überschrieben"):
                    ContentCatalog().install(plan, profile)
            download.assert_not_called()


    def test_modrinth_version_id_pins_to_the_requested_compatible_release(self):
        project = {"id": "abc123", "slug": "example-mod", "title": "Example Mod", "project_type": "mod"}
        checksum = "a" * 128
        versions = [
            {
                "id": "new-version",
                "version_number": "2.0",
                "version_type": "release",
                "status": "listed",
                "environment": "server_only",
                "loaders": ["fabric"],
                "game_versions": ["1.21.1"],
                "files": [{
                    "filename": "example-2.jar", "primary": True,
                    "url": "https://cdn.modrinth.com/data/abc123/example-2.jar",
                    "hashes": {"sha512": checksum},
                }],
            },
            {
                "id": "pinned-version",
                "version_number": "1.0",
                "version_type": "release",
                "status": "listed",
                "environment": "server_only",
                "loaders": ["fabric"],
                "game_versions": ["1.21.1"],
                "files": [{
                    "filename": "example-1.jar", "primary": True,
                    "url": "https://cdn.modrinth.com/data/abc123/example-1.jar",
                    "hashes": {"sha512": checksum},
                }],
            },
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                plan = ContentCatalog().prepare_install(
                    "modrinth", "mod", "abc123", profile, version_id="pinned-version"
                )
        self.assertEqual(plan.file_version, "1.0")
        self.assertEqual(plan.file_name, "example-1.jar")

    def test_modrinth_stable_release_wins_over_newer_beta_and_alpha_versions(self):
        project = {
            "id": "stable-first",
            "slug": "stable-first",
            "title": "Stable First",
            "project_type": "mod",
        }

        def version(version_id, version_type, version_number):
            return {
                "id": version_id,
                "version_number": version_number,
                "version_type": version_type,
                "status": "listed",
                "environment": "server_only",
                "loaders": ["fabric"],
                "game_versions": ["1.21.1"],
                "files": [{
                    "filename": f"stable-first-{version_id}.jar",
                    "primary": True,
                    "url": f"https://cdn.modrinth.com/data/stable-first/{version_id}.jar",
                    "hashes": {"sha512": ("a" if version_type == "release" else "b") * 128},
                }],
            }

        versions = [
            version("alpha-newest", "alpha", "3.0-alpha"),
            version("beta-newer", "beta", "2.0-beta"),
            version("stable", "release", "1.0"),
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                plan = ContentCatalog().prepare_install(
                    "modrinth", "mod", "stable-first", profile, include_beta=True, include_alpha=True
                )
        self.assertEqual(plan.release_channel, "release")
        self.assertEqual(plan.file_version, "1.0")

        versions_without_stable = [item for item in versions if item["version_type"] != "release"]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions_without_stable]):
                fallback = ContentCatalog().prepare_install(
                    "modrinth", "mod", "stable-first", profile, include_beta=True, include_alpha=True
                )
        self.assertEqual(fallback.release_channel, "beta")
        self.assertEqual(fallback.file_version, "2.0-beta")

    def test_simple_voice_chat_style_beta_build_requires_explicit_opt_in(self):
        checksum = "c" * 128
        project = {
            "id": "9eGKb6K1",
            "slug": "simple-voice-chat",
            "title": "Simple Voice Chat",
            "project_type": "mod",
        }
        versions = [
            {
                "id": "voice-beta",
                "version_number": "fabric-2.6.27+26.3",
                "version_type": "beta",
                "status": "listed",
                "environment": "client_or_server_prefers_both",
                "loaders": ["fabric"],
                "game_versions": ["26.3"],
                "files": [
                    {
                        "filename": "voicechat-fabric-2.6.27+26.3.jar",
                        "primary": True,
                        "url": "https://cdn.modrinth.com/data/9eGKb6K1/voicechat-fabric-2.6.27+26.3.jar",
                        "hashes": {"sha512": checksum},
                    }
                ],
            }
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            profile.minecraft_version = "26.3"
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                with self.assertRaisesRegex(CatalogError, "Kanal: stabil"):
                    ContentCatalog().prepare_install("modrinth", "mod", "9eGKb6K1", profile)
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                plan = ContentCatalog().prepare_install(
                    "modrinth", "mod", "9eGKb6K1", profile, include_beta=True
                )
        self.assertEqual(plan.file_version, "fabric-2.6.27+26.3")
        self.assertEqual(plan.release_channel, "beta")

    def test_alpha_modrinth_fallback_is_separate_from_beta_opt_in(self):
        project = {
            "id": "alpha-project",
            "slug": "alpha-project",
            "title": "Alpha Project",
            "project_type": "mod",
            "client_side": "optional",
            "server_side": "required",
        }
        versions = [
            {
                "id": "beta-version",
                "version_number": "2.0-beta",
                "version_type": "beta",
                "status": "listed",
                "environment": "client_and_server",
                "loaders": ["fabric"],
                "game_versions": ["26.3"],
                "files": [{
                    "filename": "alpha-project-beta.jar",
                    "primary": True,
                    "url": "https://cdn.modrinth.com/data/alpha-project/beta.jar",
                    "hashes": {"sha512": "b" * 128},
                }],
            },
            {
                "id": "alpha-version",
                "version_number": "2.0-alpha",
                "version_type": "alpha",
                "status": "listed",
                "environment": "client_and_server",
                "loaders": ["fabric"],
                "game_versions": ["26.3"],
                "files": [{
                    "filename": "alpha-project-alpha.jar",
                    "primary": True,
                    "url": "https://cdn.modrinth.com/data/alpha-project/alpha.jar",
                    "hashes": {"sha512": "a" * 128},
                }],
            },
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            profile.minecraft_version = "26.3"
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                with self.assertRaisesRegex(CatalogError, "Kanal: stabil"):
                    catalog.prepare_install("modrinth", "mod", "alpha-project", profile)
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                alpha_plan = catalog.prepare_install(
                    "modrinth", "mod", "alpha-project", profile, include_alpha=True
                )
            self.assertEqual(alpha_plan.release_channel, "alpha")
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                beta_plan = catalog.prepare_install(
                    "modrinth", "mod", "alpha-project", profile, include_beta=True
                )
            self.assertEqual(beta_plan.release_channel, "beta")
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_zip):
                with self.assertRaisesRegex(CatalogError, "allow_alpha=True"):
                    catalog.install(alpha_plan, profile)
                installed = catalog.install(alpha_plan, profile, allow_alpha=True)
            self.assertTrue(installed.is_file())
            self.assertEqual(catalog.installed(profile)[0]["release_channel"], "alpha")

    def test_beta_modrinth_build_requires_explicit_install_opt_in(self):
        checksum = "b" * 128
        project = {"id": "wKkoqHrH", "slug": "geyser", "title": "Geyser", "project_type": "mod"}
        versions = [
            {
                "id": "beta-version",
                "version_number": "2.12.0-b1265",
                "version_type": "beta",
                "status": "listed",
                "environment": "server_only",
                "loaders": ["fabric"],
                "game_versions": ["26.3"],
                "dependencies": [{"dependency_type": "required", "project_id": "P7dR8mSH"}],
                "files": [
                    {
                        "filename": "Geyser-Fabric-2.12.0-b1265.jar",
                        "primary": True,
                        "url": "https://cdn.modrinth.com/data/wKkoqHrH/Geyser-Fabric-2.12.0-b1265.jar",
                        "hashes": {"sha512": checksum},
                    }
                ],
            }
        ]
        with tempfile.TemporaryDirectory() as temp:
            profile = _profile(Path(temp))
            profile.minecraft_version = "26.3"
            catalog = ContentCatalog()
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                plan = catalog.prepare_install(
                    "modrinth", "mod", "wKkoqHrH", profile, include_beta=True, version_id="beta-version"
                )
            self.assertEqual(plan.release_channel, "beta")
            self.assertEqual(plan.required_dependencies, ("P7dR8mSH",))
            with patch("minecraft_server_creator.catalog._request_json", side_effect=[project, versions]):
                with self.assertRaisesRegex(CatalogError, "Kanal: stabil"):
                    catalog.prepare_install("modrinth", "mod", "wKkoqHrH", profile, version_id="beta-version")
            with patch("minecraft_server_creator.catalog._request_json") as request:
                with self.assertRaisesRegex(CatalogError, "Versions-ID ist ungültig"):
                    catalog.prepare_install("modrinth", "mod", "wKkoqHrH", profile, version_id="bad id")
                request.assert_not_called()
            with patch("minecraft_server_creator.catalog.download_file", side_effect=_write_zip) as download:
                with self.assertRaisesRegex(CatalogError, "ausdrückliche Opt-in"):
                    catalog.install(plan, profile)
                download.assert_not_called()
                installed = catalog.install(plan, profile, allow_beta=True)
            self.assertEqual(installed.name, "Geyser-Fabric-2.12.0-b1265.jar")
            self.assertEqual(catalog.installed(profile)[0]["release_channel"], "beta")


if __name__ == "__main__":
    unittest.main()
