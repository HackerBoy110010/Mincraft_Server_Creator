from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import tempfile
from datetime import datetime, timezone
from typing import Any
import uuid


class DashboardFileError(RuntimeError):
    """A remote file operation was refused or could not be completed safely."""


CHUNK_BYTES = 192 * 1024
MAX_UPLOAD_BYTES = 1024 * 1024 * 1024
MAX_TEXT_BYTES = 2 * 1024 * 1024
_SHA256 = frozenset("0123456789abcdef")
_TRASH_ID = re.compile(r"[0-9a-f]{32}\Z")


class SafeProfileFiles:
    """Confine dashboard file operations to the selected MCSC profile."""

    def __init__(self, server_dir: str | Path) -> None:
        raw_root = Path(server_dir).expanduser()
        if raw_root.is_symlink():
            raise DashboardFileError("Der konfigurierte Serverordner darf kein symbolischer Link sein.")
        if not raw_root.is_absolute():
            raise DashboardFileError("Der konfigurierte Serverordner muss absolut sein.")
        current = Path(raw_root.anchor)
        for component in raw_root.parts[1:]:
            current = current / component
            if current.is_symlink():
                raise DashboardFileError("Der konfigurierte Serverpfad darf keine symbolischen Links enthalten.")
        try:
            self.root = raw_root.resolve(strict=True)
        except OSError as exc:
            raise DashboardFileError(f"Der Serverordner kann nicht sicher geöffnet werden: {exc}") from exc
        if not self.root.is_dir():
            raise DashboardFileError("Der konfigurierte Serverpfad ist kein Ordner.")
        self._uploads: dict[str, dict[str, Any]] = {}
        self._downloads: dict[str, dict[str, Any]] = {}

    @staticmethod
    def _relative(value: Any, *, allow_root: bool = False) -> str:
        if not isinstance(value, str) or "\x00" in value or "\\" in value:
            raise DashboardFileError("Der Dateipfad ist ungültig.")
        if value == "" and allow_root:
            return ""
        if value.startswith("/") or value.endswith("/"):
            raise DashboardFileError("Erlaubt sind nur relative Pfade innerhalb des Serverprofils.")
        if value == "backups/.mcsc-dashboard-trash" or value.startswith("backups/.mcsc-dashboard-trash/") or value == "backups/.mcsc-dashboard-history" or value.startswith("backups/.mcsc-dashboard-history/"):
            raise DashboardFileError("Interne Dashboard-Sicherungen sind im Dateimanager nicht direkt zugänglich.")
        parts = value.split("/")
        if not parts or any(part in {"", ".", ".."} for part in parts):
            raise DashboardFileError("Der Pfad darf keine leeren, '.'- oder '..'-Bestandteile enthalten.")
        if any(any(ord(char) < 32 or ord(char) == 127 for char in part) for part in parts):
            raise DashboardFileError("Der Pfad darf keine Steuerzeichen enthalten.")
        return PurePosixPath(*parts).as_posix()

    def _path(self, value: Any, *, allow_root: bool = False, must_exist: bool = False) -> tuple[str, Path]:
        relative = self._relative(value, allow_root=allow_root)
        candidate = self.root
        if relative:
            for component in PurePosixPath(relative).parts:
                candidate = candidate / component
                try:
                    if candidate.is_symlink():
                        raise DashboardFileError(f"Symbolische Links werden nicht verfolgt: {relative}")
                    resolved = candidate.resolve(strict=False)
                except DashboardFileError:
                    raise
                except OSError as exc:
                    raise DashboardFileError(f"Der Pfad kann nicht sicher aufgelöst werden: {relative}") from exc
                try:
                    resolved.relative_to(self.root)
                except ValueError as exc:
                    raise DashboardFileError("Der angeforderte Pfad liegt außerhalb des Serverprofils.") from exc
        if candidate.is_symlink():
            raise DashboardFileError(f"Symbolische Links werden nicht verfolgt: {relative or '/'}")
        if must_exist and not candidate.exists():
            raise DashboardFileError(f"Datei oder Ordner wurde nicht gefunden: {relative or '/'}")
        return relative, candidate

    def _parent(self, relative: str) -> Path:
        if not relative:
            return self.root
        parent_relative = PurePosixPath(relative).parent.as_posix()
        if parent_relative == ".":
            return self.root
        _, parent = self._path(parent_relative, must_exist=True)
        if not parent.is_dir():
            raise DashboardFileError("Der Zielordner existiert nicht.")
        return parent

    @staticmethod
    def _sha256(path: Path) -> str:
        digest = hashlib.sha256()
        try:
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
        except OSError as exc:
            raise DashboardFileError(f"Datei kann nicht gelesen werden: {exc}") from exc
        return digest.hexdigest()

    def _private_folder(self, *parts: str) -> Path:
        current = self.root / "backups"
        if current.is_symlink():
            raise DashboardFileError("Der backups-Ordner darf kein symbolischer Link sein.")
        current.mkdir(mode=0o700, parents=True, exist_ok=True)
        if current.resolve(strict=True).parent != self.root:
            raise DashboardFileError("Der backups-Ordner liegt nicht sicher im Serverprofil.")
        for part in parts:
            if not part or part in {".", ".."} or "/" in part or "\\" in part:
                raise DashboardFileError("Ungültiger interner Sicherungspfad.")
            child = current / part
            if child.is_symlink():
                raise DashboardFileError("Ein interner Sicherungspfad ist ein symbolischer Link.")
            child.mkdir(mode=0o700, exist_ok=True)
            if child.resolve(strict=True).parent != current.resolve(strict=True):
                raise DashboardFileError("Ein interner Sicherungspfad liegt außerhalb des vorgesehenen Ordners.")
            current = child
        return current

    def _backup_file(self, target: Path, relative: str) -> str:
        if target.is_symlink() or not target.is_file():
            raise DashboardFileError("Nur reguläre Dateien können vor dem Ersetzen gesichert werden.")
        history = self._private_folder(".mcsc-dashboard-history")
        destination = history / f"{uuid.uuid4().hex}-{PurePosixPath(relative).name}"
        try:
            shutil.copy2(target, destination, follow_symlinks=False)
        except OSError as exc:
            destination.unlink(missing_ok=True)
            raise DashboardFileError(f"Sicherung der vorhandenen Datei fehlgeschlagen; nichts wurde ersetzt: {exc}") from exc
        return destination.relative_to(self.root).as_posix()

    def backup_file(self, path_value: str, expected_sha256: str | None = None) -> dict[str, str]:
        relative, target = self._path(path_value, must_exist=True)
        if not target.is_file() or target.is_symlink():
            raise DashboardFileError("Nur reguläre Dateien können gesichert werden.")
        digest = self._sha256(target)
        if expected_sha256 is not None and digest != expected_sha256:
            raise DashboardFileError("Die Datei wurde seit dem Lesen verändert. Lade sie neu, bevor du die Änderung sicherst.")
        return {"path": relative, "sha256": digest, "backup_path": self._backup_file(target, relative)}

    @staticmethod
    def _atomic_write(target: Path, data: bytes, mode: int = 0o600) -> None:
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile("wb", dir=target.parent, prefix=f".{target.name}.", suffix=".tmp", delete=False) as stream:
                temporary = Path(stream.name)
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            if os.name != "nt":
                os.chmod(temporary, mode & 0o777)
            os.replace(temporary, target)
        except OSError as exc:
            raise DashboardFileError(f"Datei konnte nicht sicher gespeichert werden: {exc}") from exc
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def list_directory(self, path_value: str = "") -> dict[str, Any]:
        relative, folder = self._path(path_value, allow_root=True, must_exist=True)
        if not folder.is_dir():
            raise DashboardFileError("Der ausgewählte Pfad ist kein Ordner.")
        entries: list[dict[str, Any]] = []
        try:
            children = list(folder.iterdir())

            def sort_key(child: Path) -> tuple[int, str]:
                try:
                    kind = 0 if stat.S_ISDIR(child.lstat().st_mode) else 1
                except OSError:
                    kind = 2
                return kind, child.name.casefold()

            children.sort(key=sort_key)
            for child in children:
                if relative == "backups" and child.name in {".mcsc-dashboard-trash", ".mcsc-dashboard-history"}:
                    continue
                try:
                    info = child.lstat()
                except OSError:
                    continue
                if stat.S_ISLNK(info.st_mode):
                    kind = "symlink"
                elif stat.S_ISDIR(info.st_mode):
                    kind = "directory"
                elif stat.S_ISREG(info.st_mode):
                    kind = "file"
                else:
                    kind = "other"
                child_relative = f"{relative}/{child.name}" if relative else child.name
                entries.append({
                    "name": child.name,
                    "path": child_relative,
                    "kind": kind,
                    "size": info.st_size if kind == "file" else None,
                    "modified_at": datetime.fromtimestamp(info.st_mtime, timezone.utc).isoformat(),
                    "can_open": kind == "directory",
                    "can_download": kind == "file",
                    "can_edit": kind == "file" and info.st_size <= MAX_TEXT_BYTES,
                })
        except OSError as exc:
            raise DashboardFileError(f"Ordnerinhalt konnte nicht gelesen werden: {exc}") from exc
        return {"path": relative, "entries": entries}

    def read_text(self, path_value: str) -> dict[str, Any]:
        relative, target = self._path(path_value, must_exist=True)
        if not target.is_file():
            raise DashboardFileError("Nur reguläre Dateien können im Texteditor geöffnet werden.")
        try:
            info = target.stat()
            if info.st_size > MAX_TEXT_BYTES:
                raise DashboardFileError("Die Textdatei ist größer als das Editorlimit von 2 MiB.")
            content = target.read_bytes()
            text = content.decode("utf-8")
        except DashboardFileError:
            raise
        except (OSError, UnicodeError) as exc:
            raise DashboardFileError("Datei ist nicht als UTF-8-Text lesbar; nutze stattdessen den Download.") from exc
        return {"path": relative, "content": text, "sha256": hashlib.sha256(content).hexdigest(), "size": len(content)}

    def write_text(self, path_value: str, content: str, expected_sha256: str | None) -> dict[str, Any]:
        relative, target = self._path(path_value)
        if not relative:
            raise DashboardFileError("Der Server-Hauptordner kann nicht als Datei gespeichert werden.")
        if not isinstance(content, str) or len(content.encode("utf-8")) > MAX_TEXT_BYTES:
            raise DashboardFileError("Der Text ist ungültig oder überschreitet das Editorlimit von 2 MiB.")
        self._parent(relative)
        backup_path = None
        mode = 0o600
        if target.exists() or target.is_symlink():
            if target.is_symlink() or not target.is_file():
                raise DashboardFileError("Nur reguläre Dateien können im Texteditor ersetzt werden.")
            if not isinstance(expected_sha256, str) or len(expected_sha256) != 64 or any(char not in _SHA256 for char in expected_sha256):
                raise DashboardFileError("Zum Speichern einer vorhandenen Datei fehlt ihre erwartete Prüfsumme.")
            if self._sha256(target) != expected_sha256:
                raise DashboardFileError("Die Datei wurde seit dem Öffnen verändert. Lade sie neu, bevor du speicherst.")
            mode = stat.S_IMODE(target.stat().st_mode)
            backup_path = self._backup_file(target, relative)
        elif expected_sha256 is not None:
            raise DashboardFileError("Die Datei wurde inzwischen entfernt. Lade den Ordner neu.")
        self._atomic_write(target, content.encode("utf-8"), mode)
        return {"path": relative, "sha256": self._sha256(target), "backup_path": backup_path}

    def make_directory(self, path_value: str) -> dict[str, str]:
        relative, target = self._path(path_value)
        if not relative:
            raise DashboardFileError("Der Server-Hauptordner kann nicht neu angelegt werden.")
        self._parent(relative)
        if target.exists() or target.is_symlink():
            raise DashboardFileError("Ein Datei- oder Ordnername an diesem Ziel existiert bereits.")
        try:
            target.mkdir(mode=0o700)
        except OSError as exc:
            raise DashboardFileError(f"Ordner konnte nicht angelegt werden: {exc}") from exc
        return {"path": relative}

    def rename(self, source_value: str, destination_value: str) -> dict[str, str]:
        source_relative, source = self._path(source_value, must_exist=True)
        destination_relative, destination = self._path(destination_value)
        if not source_relative or not destination_relative:
            raise DashboardFileError("Der Server-Hauptordner kann nicht umbenannt oder verschoben werden.")
        if source_relative.startswith("backups/.mcsc-dashboard-") or source_relative == "backups/.mcsc-dashboard-history":
            raise DashboardFileError("Interne Dashboard-Sicherungen können nicht verschoben werden.")
        if source.is_symlink() or not (source.is_file() or source.is_dir()):
            raise DashboardFileError("Nur reguläre Dateien und Ordner können verschoben werden.")
        if os.path.ismount(source):
            raise DashboardFileError("Ein separater Mountpoint kann nicht verschoben werden.")
        self._parent(destination_relative)
        if destination.exists() or destination.is_symlink():
            raise DashboardFileError("Am Ziel existiert bereits ein Element; Überschreiben ist nicht erlaubt.")
        try:
            os.replace(source, destination)
        except OSError as exc:
            raise DashboardFileError(f"Datei oder Ordner konnte nicht verschoben werden: {exc}") from exc
        return {"path": destination_relative}

    def delete(self, path_value: str, *, confirmed: bool) -> dict[str, str]:
        if confirmed is not True:
            raise DashboardFileError("Löschen benötigt eine ausdrückliche Bestätigung.")
        relative, target = self._path(path_value, must_exist=True)
        if not relative or relative == "backups" or relative.startswith("backups/.mcsc-dashboard-"):
            raise DashboardFileError("Server-Hauptordner und interne Dashboard-Sicherungen können nicht gelöscht werden.")
        if target.is_symlink() or not (target.is_file() or target.is_dir()):
            raise DashboardFileError("Nur reguläre Dateien und Ordner können in den Papierkorb verschoben werden.")
        if os.path.ismount(target):
            raise DashboardFileError("Ein separater Mountpoint kann nicht in den Papierkorb verschoben werden.")
        trash = self._private_folder(".mcsc-dashboard-trash")
        trash_id = uuid.uuid4().hex
        transaction = trash / trash_id
        transaction.mkdir(mode=0o700)
        payload = transaction / "payload"
        record_path = transaction / "record.json"
        record = {"id": trash_id, "original_path": relative, "kind": "directory" if target.is_dir() else "file", "deleted_at": datetime.now(timezone.utc).isoformat()}
        try:
            os.replace(target, payload)
            self._atomic_write(record_path, (json.dumps(record, ensure_ascii=False) + "\n").encode("utf-8"))
        except OSError as exc:
            try:
                if payload.exists() and not target.exists():
                    os.replace(payload, target)
            finally:
                shutil.rmtree(transaction, ignore_errors=True)
            raise DashboardFileError(f"Element konnte nicht in den wiederherstellbaren Papierkorb verschoben werden: {exc}") from exc
        return record

    def list_trash(self) -> dict[str, list[dict[str, str]]]:
        backups = self.root / "backups"
        if backups.is_symlink():
            raise DashboardFileError("Der backups-Ordner darf kein symbolischer Link sein.")
        trash_root = backups / ".mcsc-dashboard-trash"
        if trash_root.is_symlink():
            raise DashboardFileError("Der interne Papierkorb darf kein symbolischer Link sein.")
        if not trash_root.exists():
            return {"items": []}
        try:
            transactions = sorted(trash_root.iterdir(), key=lambda item: item.name, reverse=True)
        except OSError as exc:
            raise DashboardFileError(f"Papierkorb konnte nicht gelesen werden: {exc}") from exc
        items: list[dict[str, str]] = []
        for transaction in transactions[:500]:
            if not _TRASH_ID.fullmatch(transaction.name) or transaction.is_symlink() or not transaction.is_dir():
                continue
            record_path = transaction / "record.json"
            payload = transaction / "payload"
            if record_path.is_symlink() or payload.is_symlink() or not record_path.is_file() or not payload.exists():
                continue
            try:
                record = json.loads(record_path.read_text(encoding="utf-8"))
                relative = self._relative(record.get("original_path"))
            except (OSError, UnicodeError, json.JSONDecodeError, DashboardFileError):
                continue
            kind = record.get("kind")
            if kind not in {"file", "directory"} or not isinstance(record.get("deleted_at"), str):
                continue
            items.append({"id": transaction.name, "original_path": relative, "kind": kind, "deleted_at": record["deleted_at"]})
        return {"items": items}

    def restore(self, trash_id: str, *, confirmed: bool) -> dict[str, str]:
        if confirmed is not True:
            raise DashboardFileError("Wiederherstellen benötigt eine ausdrückliche Bestätigung.")
        if not isinstance(trash_id, str) or not _TRASH_ID.fullmatch(trash_id):
            raise DashboardFileError("Die Papierkorb-ID ist ungültig.")
        trash_root = self._private_folder(".mcsc-dashboard-trash")
        transaction = trash_root / trash_id
        record_path = transaction / "record.json"
        payload = transaction / "payload"
        if transaction.is_symlink() or record_path.is_symlink() or payload.is_symlink() or not record_path.is_file() or not payload.exists():
            raise DashboardFileError("Der Papierkorb-Eintrag fehlt oder ist beschädigt.")
        try:
            record = json.loads(record_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            raise DashboardFileError("Der Papierkorb-Eintrag kann nicht sicher gelesen werden.") from exc
        relative, target = self._path(record.get("original_path"))
        if not relative or relative == "backups" or relative.startswith("backups/.mcsc-dashboard-"):
            raise DashboardFileError("Der gespeicherte ursprüngliche Pfad ist nicht zulässig.")
        self._parent(relative)
        if target.exists() or target.is_symlink():
            raise DashboardFileError("Am ursprünglichen Ort existiert bereits ein Element. Verschiebe es zuerst.")
        try:
            os.replace(payload, target)
            shutil.rmtree(transaction)
        except OSError as exc:
            raise DashboardFileError(f"Element konnte nicht wiederhergestellt werden: {exc}") from exc
        return {"path": relative}

    def upload_begin(self, path_value: str, total_size: int, sha256: str, *, overwrite: bool = False) -> dict[str, Any]:
        relative, target = self._path(path_value)
        if not relative:
            raise DashboardFileError("Der Server-Hauptordner kann keine Datei sein.")
        if isinstance(total_size, bool) or not isinstance(total_size, int) or not 0 <= total_size <= MAX_UPLOAD_BYTES:
            raise DashboardFileError("Dateigröße muss zwischen 0 Byte und 1 GiB liegen.")
        if not isinstance(sha256, str) or len(sha256) != 64 or any(char not in _SHA256 for char in sha256):
            raise DashboardFileError("Der Upload benötigt eine gültige SHA-256-Prüfsumme.")
        if not isinstance(overwrite, bool):
            raise DashboardFileError("Die Überschreibauswahl ist ungültig.")
        parent = self._parent(relative)
        existing_digest = None
        existing_mode = 0o600
        if target.exists() or target.is_symlink():
            if not overwrite:
                raise DashboardFileError("Die Zieldatei existiert bereits. Überschreiben wurde nicht bestätigt.")
            if target.is_symlink() or not target.is_file():
                raise DashboardFileError("Nur eine vorhandene reguläre Datei kann ersetzt werden.")
            existing_digest = self._sha256(target)
            existing_mode = stat.S_IMODE(target.stat().st_mode)
        try:
            descriptor, temp_name = tempfile.mkstemp(prefix=f".{target.name}.mcsc-upload-", suffix=".tmp", dir=parent)
            os.close(descriptor)
            if os.name != "nt":
                os.chmod(temp_name, 0o600)
        except OSError as exc:
            raise DashboardFileError(f"Temporäre Upload-Datei konnte nicht angelegt werden: {exc}") from exc
        upload_id = uuid.uuid4().hex
        self._uploads[upload_id] = {"path": relative, "temporary": Path(temp_name), "size": total_size, "sha256": sha256, "received": 0, "digest": hashlib.sha256(), "overwrite": overwrite, "existing_digest": existing_digest, "existing_mode": existing_mode}
        return {"upload_id": upload_id, "chunk_bytes": CHUNK_BYTES}

    def upload_chunk(self, upload_id: str, offset: int, encoded_data: str) -> dict[str, int]:
        session = self._uploads.get(upload_id)
        if not session:
            raise DashboardFileError("Der Upload ist abgelaufen oder wurde abgebrochen.")
        if isinstance(offset, bool) or not isinstance(offset, int) or offset != session["received"]:
            raise DashboardFileError("Upload-Reihenfolge stimmt nicht; der Upload wurde nicht fortgesetzt.")
        if not isinstance(encoded_data, str) or len(encoded_data) > ((CHUNK_BYTES + 2) // 3) * 4 + 8:
            raise DashboardFileError("Upload-Block überschreitet die zulässige Größe.")
        try:
            data = base64.b64decode(encoded_data, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise DashboardFileError("Upload-Block ist kein gültiges Base64.") from exc
        if len(data) > CHUNK_BYTES or session["received"] + len(data) > session["size"]:
            raise DashboardFileError("Upload-Block überschreitet die angekündigte Dateigröße.")
        try:
            with session["temporary"].open("ab") as stream:
                stream.write(data)
                stream.flush()
        except OSError as exc:
            self._discard_upload(upload_id)
            raise DashboardFileError(f"Upload-Block konnte nicht geschrieben werden: {exc}") from exc
        session["digest"].update(data)
        session["received"] += len(data)
        return {"received": session["received"], "size": session["size"]}

    def upload_finish(self, upload_id: str) -> dict[str, Any]:
        session = self._uploads.get(upload_id)
        if not session:
            raise DashboardFileError("Der Upload ist abgelaufen oder wurde abgebrochen.")
        if session["received"] != session["size"] or session["digest"].hexdigest() != session["sha256"]:
            self._discard_upload(upload_id)
            raise DashboardFileError("Uploadgröße oder SHA-256 stimmt nicht; die temporäre Datei wurde entfernt.")
        relative, target = self._path(session["path"])
        self._parent(relative)
        backup_path = None
        if target.exists() or target.is_symlink():
            if not session["overwrite"] or target.is_symlink() or not target.is_file():
                self._discard_upload(upload_id)
                raise DashboardFileError("Die Zieldatei ist inzwischen vorhanden oder wurde unsicher verändert.")
            if self._sha256(target) != session["existing_digest"]:
                self._discard_upload(upload_id)
                raise DashboardFileError("Die vorhandene Zieldatei wurde während des Uploads geändert. Bitte neu versuchen.")
            backup_path = self._backup_file(target, relative)
            mode = session["existing_mode"]
        else:
            if session["existing_digest"] is not None:
                self._discard_upload(upload_id)
                raise DashboardFileError("Die vorhandene Zieldatei wurde während des Uploads entfernt. Bitte neu versuchen.")
            mode = 0o600
        try:
            if os.name != "nt":
                os.chmod(session["temporary"], mode & 0o777)
            os.replace(session["temporary"], target)
        except OSError as exc:
            self._discard_upload(upload_id)
            raise DashboardFileError(f"Upload konnte nicht sicher abgeschlossen werden: {exc}") from exc
        finally:
            self._uploads.pop(upload_id, None)
        return {"path": relative, "size": session["size"], "sha256": session["sha256"], "backup_path": backup_path}

    def _discard_upload(self, upload_id: str) -> None:
        session = self._uploads.pop(upload_id, None)
        if session:
            session["temporary"].unlink(missing_ok=True)

    def upload_cancel(self, upload_id: str) -> dict[str, bool]:
        self._discard_upload(upload_id)
        return {"cancelled": True}

    def download_begin(self, path_value: str) -> dict[str, Any]:
        relative, target = self._path(path_value, must_exist=True)
        if not target.is_file():
            raise DashboardFileError("Nur reguläre Dateien können heruntergeladen werden.")
        before = target.stat()
        digest = self._sha256(target)
        after = target.stat()
        if before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns:
            raise DashboardFileError("Datei wurde während der Vorbereitung verändert. Bitte erneut versuchen.")
        download_id = uuid.uuid4().hex
        self._downloads[download_id] = {"path": relative, "size": after.st_size, "mtime_ns": after.st_mtime_ns, "sha256": digest}
        return {"download_id": download_id, "name": target.name, "size": after.st_size, "sha256": digest, "chunk_bytes": CHUNK_BYTES}

    def download_chunk(self, download_id: str, offset: int, length: int) -> dict[str, Any]:
        session = self._downloads.get(download_id)
        if not session:
            raise DashboardFileError("Der Download ist abgelaufen oder wurde beendet.")
        if isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= session["size"]:
            raise DashboardFileError("Download-Offset ist ungültig.")
        if isinstance(length, bool) or not isinstance(length, int) or not 1 <= length <= CHUNK_BYTES:
            raise DashboardFileError("Download-Block überschreitet die zulässige Größe.")
        _, target = self._path(session["path"], must_exist=True)
        try:
            info = target.stat()
            if info.st_size != session["size"] or info.st_mtime_ns != session["mtime_ns"]:
                raise DashboardFileError("Datei wurde während des Downloads verändert. Download abgebrochen.")
            with target.open("rb") as stream:
                stream.seek(offset)
                data = stream.read(min(length, session["size"] - offset))
        except DashboardFileError:
            raise
        except OSError as exc:
            raise DashboardFileError(f"Datei-Block konnte nicht gelesen werden: {exc}") from exc
        return {"offset": offset, "data": base64.b64encode(data).decode("ascii"), "eof": offset + len(data) >= session["size"]}

    def download_finish(self, download_id: str) -> dict[str, bool]:
        self._downloads.pop(download_id, None)
        return {"finished": True}

    def cleanup(self) -> None:
        for upload_id in list(self._uploads):
            self._discard_upload(upload_id)
        self._downloads.clear()
