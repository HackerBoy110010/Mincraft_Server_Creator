from __future__ import annotations

from pathlib import Path
import re
import shlex

from .models import ServerProfile


class LaunchConfigurationError(RuntimeError):
    """Raised when a profile's launch metadata does not match its server type."""


_GC_SELECTOR = re.compile(r"-XX:[+-]Use[A-Za-z0-9]*GC\Z")
_MAX_USER_JVM_ARGS_BYTES = 1024 * 1024


def _has_custom_gc_selection(path: Path) -> bool:
    """Respect a user-selected collector in Forge/NeoForge's JVM argument file."""
    try:
        if path.stat().st_size > _MAX_USER_JVM_ARGS_BYTES:
            return True
        contents = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        # If the file cannot be inspected safely, do not risk adding a second GC.
        return True
    try:
        arguments = shlex.split(contents, comments=True, posix=True)
    except ValueError:
        return True
    return any(_GC_SELECTOR.fullmatch(argument) for argument in arguments)


def expected_launch(profile: ServerProfile) -> tuple[str, str]:
    if profile.server_type in {"vanilla", "fabric", "arclight"}:
        return "jar", "server.jar"
    if profile.server_type == "forge":
        if not profile.loader_version:
            raise LaunchConfigurationError("Für dieses Forge-Profil fehlt die installierte Loader-Version.")
        coordinate = f"{profile.minecraft_version}-{profile.loader_version}"
        return "args", f"libraries/net/minecraftforge/forge/{coordinate}/unix_args.txt"
    if profile.server_type == "neoforge":
        if not profile.loader_version:
            raise LaunchConfigurationError("Für dieses NeoForge-Profil fehlt die installierte Loader-Version.")
        return "args", f"libraries/net/neoforged/neoforge/{profile.loader_version}/unix_args.txt"
    raise LaunchConfigurationError(f"Für den Servertyp '{profile.server_type}' ist kein Startverfahren hinterlegt.")


def validate_profile_launch(profile: ServerProfile) -> Path:
    mode, target = expected_launch(profile)
    if profile.launch_mode != mode or profile.launch_target != target:
        raise LaunchConfigurationError(
            f"Die Startkonfiguration für {profile.server_type} stimmt nicht mit den installierten Metadaten überein."
        )
    root = Path(profile.server_dir).resolve()
    launch_file = root / target
    resolved_file = launch_file.resolve(strict=False)
    if (
        not launch_file.is_file()
        or launch_file.is_symlink()
        or resolved_file == root
        or root not in resolved_file.parents
    ):
        raise LaunchConfigurationError(f"Startdatei fehlt oder ist unsicher: {launch_file}")
    return launch_file


def build_java_command(profile: ServerProfile, java_path: str | Path) -> list[str]:
    validate_profile_launch(profile)
    root = Path(profile.server_dir).resolve()
    command = [str(java_path)]
    custom_gc = False
    if profile.launch_mode == "args":
        user_args = root / "user_jvm_args.txt"
        resolved_user_args = user_args.resolve(strict=False)
        if user_args.exists():
            if (
                not user_args.is_file()
                or user_args.is_symlink()
                or root not in resolved_user_args.parents
            ):
                raise LaunchConfigurationError("user_jvm_args.txt fehlt oder ist ein unsicherer Pfad.")
            custom_gc = _has_custom_gc_selection(user_args)
            command.append("@user_jvm_args.txt")
    use_zgc = profile.java_major >= 21 and not custom_gc
    # Let ZGC shrink the heap while keeping a modest floor. Older Java profiles
    # and profiles with their own collector retain the existing 1 GiB cap.
    xms_cap = 2048 if use_zgc else 1024
    xms = min(xms_cap, max(512, profile.memory_mb // 2))
    command.extend([f"-Xms{xms}M", f"-Xmx{profile.memory_mb}M"])
    if use_zgc:
        command.append("-XX:+UseZGC")
        # Java 21 and 22 need this switch explicitly. JDK 23 made generational
        # ZGC the default; later JDKs removed the now-unneeded switch.
        if profile.java_major <= 22:
            command.append("-XX:+ZGenerational")
        command.extend(["-XX:+ZUncommit", "-XX:ZUncommitDelay=30"])
    if profile.launch_mode == "jar":
        command.extend(["-jar", str(root / profile.launch_target), "nogui"])
    else:
        command.extend([f"@{profile.launch_target}", "nogui"])
    return command
