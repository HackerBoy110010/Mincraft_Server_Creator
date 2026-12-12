#!/usr/bin/env python3
"""Build the bundled Minecraft 26.3 item/block-picker catalog and sprite atlas.

Requires Pillow. The script consumes the vanilla asset tree and the compact
registry/availability manifest in scripts/data/minecraft-picker-source.json.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any

try:
    from PIL import Image, ImageDraw
except ImportError as exc:  # pragma: no cover - utility script, not runtime code
    raise SystemExit("Install Pillow first: python -m pip install Pillow") from exc

if __package__ in {None, ""}:  # Support both `python scripts/...` and package imports in tests.
    from minecraft_picker_icons import render_block_model
else:
    from .minecraft_picker_icons import render_block_model

CELL_SIZE = 16
ATLAS_COLUMNS = 32

DYE_COLORS = {
    "white": (249, 255, 254),
    "orange": (249, 128, 29),
    "magenta": (199, 78, 189),
    "light_blue": (58, 179, 218),
    "yellow": (254, 216, 61),
    "lime": (128, 199, 31),
    "pink": (243, 139, 170),
    "gray": (71, 79, 82),
    "light_gray": (157, 157, 151),
    "cyan": (22, 156, 156),
    "purple": (137, 50, 184),
    "blue": (60, 68, 170),
    "brown": (131, 84, 50),
    "green": (94, 124, 22),
    "red": (176, 46, 38),
    "black": (29, 29, 33),
}

HEAD_TEXTURES = {
    "creeper_head": "textures/entity/creeper/creeper.png",
    "dragon_head": "textures/entity/enderdragon/dragon.png",
    "piglin_head": "textures/entity/piglin/piglin.png",
    "player_head": "textures/entity/player/wide/steve.png",
    "skeleton_skull": "textures/entity/skeleton/skeleton.png",
    "wither_skeleton_skull": "textures/entity/skeleton/wither_skeleton.png",
    "zombie_head": "textures/entity/zombie/zombie.png",
}

TAG_LABELS_DE = {
    "flowers": "Blumen",
    "logs": "Baumstämme",
    "logs_that_burn": "Brennbare Baumstämme",
    "planks": "Bretter",
    "small_flowers": "Kleine Blumen",
    "stone_crafting_materials": "Steinmaterialien",
    "stone_tool_materials": "Steinwerkzeug-Materialien",
    "wooden_slabs": "Holzstufen",
    "wool": "Wolle",
}

TAG_LABELS_EN = {
    "flowers": "Flowers",
    "logs": "Logs",
    "logs_that_burn": "Logs That Burn",
    "planks": "Planks",
    "small_flowers": "Small Flowers",
    "stone_crafting_materials": "Stone Crafting Materials",
    "stone_tool_materials": "Stone Tool Materials",
    "wooden_slabs": "Wooden Slabs",
    "wool": "Wool",
}


def normalize_texture_reference(value: Any) -> str | None:
    if not isinstance(value, str) or value.startswith("#"):
        return None
    if value.startswith("minecraft:textures/"):
        return value.removeprefix("minecraft:textures/")
    if value.startswith("textures/"):
        return value.removeprefix("textures/")
    if ":" in value:
        namespace, value = value.split(":", 1)
        if namespace != "minecraft":
            return None
    return value


def texture_file(asset_root: Path, texture_id: Any) -> Path | None:
    normalized = normalize_texture_reference(texture_id)
    if not normalized:
        return None
    filename = normalized if normalized.endswith(".png") else f"{normalized}.png"
    path = asset_root / "textures" / filename
    return path if path.is_file() else None


def model_references(node: Any) -> list[str]:
    """Find item-model targets, preferring a stable fallback when present."""
    if isinstance(node, list):
        return [reference for child in node for reference in model_references(child)]
    if not isinstance(node, dict):
        return []

    model_type = str(node.get("type", ""))
    if model_type.endswith(":model") and isinstance(node.get("model"), str):
        return [node["model"]]
    if model_type.endswith(":special") and isinstance(node.get("base"), str):
        return [node["base"]]

    references: list[str] = []
    for key in ("fallback", "on_false", "on_true", "base", "model", "models", "entries", "cases"):
        child = node.get(key)
        references.extend(model_references(child))
    return references


def find_special_model(node: Any) -> dict[str, Any] | None:
    if isinstance(node, list):
        for child in node:
            found = find_special_model(child)
            if found:
                return found
        return None
    if not isinstance(node, dict):
        return None
    if str(node.get("type", "")).endswith(":special"):
        model = node.get("model")
        return model if isinstance(model, dict) else None
    for key in ("fallback", "on_false", "on_true", "cases", "entries", "models", "model"):
        found = find_special_model(node.get(key))
        if found:
            return found
    return None


def resolve_model(asset_root: Path, model_id: str, seen: set[str] | None = None) -> dict[str, Any] | None:
    """Resolve a vanilla model's parent chain, geometry, textures, and display data."""
    seen = set() if seen is None else seen
    namespace, separator, normalized_model = model_id.partition(":")
    if not separator:
        normalized_model = namespace
        namespace = "minecraft"
    if namespace != "minecraft":
        return None
    marker = f"{namespace}:{normalized_model}"
    if marker in seen:
        return None
    seen.add(marker)

    model_path = asset_root / "models" / f"{normalized_model}.json"
    if not model_path.is_file():
        return None
    try:
        model = json.loads(model_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None

    parent_model: dict[str, Any] = {}
    parent = model.get("parent")
    if isinstance(parent, str):
        parent_model = resolve_model(asset_root, parent, seen) or {}

    resolved = dict(parent_model)
    resolved.update(model)
    textures = dict(parent_model.get("textures", {}))
    if isinstance(model.get("textures"), dict):
        textures.update(model["textures"])
    resolved["textures"] = textures
    if "elements" not in model and "elements" in parent_model:
        resolved["elements"] = parent_model["elements"]
    display = dict(parent_model.get("display", {}))
    if isinstance(model.get("display"), dict):
        display.update(model["display"])
    resolved["display"] = display
    return resolved


def resolve_texture_reference(textures: dict[str, Any], reference: Any) -> str | None:
    seen: set[str] = set()
    value = reference
    while True:
        if isinstance(value, dict):
            value = value.get("sprite")
        if not isinstance(value, str) or not value.startswith("#"):
            return value if isinstance(value, str) else None
        key = value[1:]
        if key in seen or key not in textures:
            return None
        seen.add(key)
        value = textures[key]


def model_textures(asset_root: Path, model_id: str) -> dict[str, str]:
    model = resolve_model(asset_root, model_id)
    if not model:
        return {}
    resolved: dict[str, str] = {}
    for key, value in model.get("textures", {}).items():
        texture = resolve_texture_reference(model["textures"], value)
        if texture_file(asset_root, texture):
            resolved[key] = texture
    return resolved


def first_special(asset_root: Path, special: dict[str, Any] | None) -> Path | None:
    if not special:
        return None
    kind = str(special.get("type", ""))
    if kind == "minecraft:banner":
        return None  # Banner icons are drawn from Minecraft's dye palette below.
    if kind == "minecraft:shield":
        return texture_file(asset_root, "minecraft:textures/entity/shield/shield_base.png")
    if kind in {"minecraft:player_head", "minecraft:head"}:
        return None  # Head skins need a face crop rather than a whole entity texture.
    if kind == "minecraft:decorated_pot":
        return texture_file(asset_root, "minecraft:textures/entity/decorated_pot/decorated_pot_side.png")
    if kind == "minecraft:chest":
        texture_name = normalize_texture_reference(special.get("texture")) or "normal"
        if texture_name == "copper":
            texture_name = "copper"
        return texture_file(asset_root, f"minecraft:textures/entity/chest/{texture_name}.png")
    texture = special.get("texture")
    if texture:
        resolved = texture_file(asset_root, texture)
        if resolved:
            return resolved
    return None


def special_icon(asset_root: Path, item_id: str, special: dict[str, Any] | None) -> tuple[str, Image.Image] | tuple[str, Path] | None:
    if item_id.endswith("_banner") and item_id.removesuffix("_banner") in DYE_COLORS:
        color_name = item_id.removesuffix("_banner")
        rgb = DYE_COLORS[color_name]
        image = Image.new("RGBA", (CELL_SIZE, CELL_SIZE), (0, 0, 0, 0))
        draw = ImageDraw.Draw(image)
        outline = (56, 42, 30, 255)
        cloth = (*rgb, 255)
        shade = tuple(max(0, channel - 34) for channel in rgb) + (255,)
        # The vanilla banner special model is assembled at runtime. This pixel-art
        # miniature uses its matching dye color and the game's familiar flag silhouette.
        draw.rectangle((2, 2, 3, 14), fill=(99, 68, 37, 255))
        draw.polygon([(4, 1), (13, 1), (13, 9), (9, 12), (4, 9)], fill=cloth, outline=outline)
        draw.line((5, 2, 12, 2), fill=tuple(min(255, channel + 24) for channel in rgb) + (255,))
        draw.line((5, 8, 9, 10, 12, 8), fill=shade)
        return (f"generated/banner/{color_name}", image)

    if item_id in HEAD_TEXTURES:
        path = texture_file(asset_root, f"minecraft:{HEAD_TEXTURES[item_id]}")
        if path:
            return (f"generated/head/{item_id}", crop_head(path))

    if special:
        resolved = first_special(asset_root, special)
        if resolved:
            return (f"asset/{resolved.relative_to(asset_root / 'textures').as_posix()}", resolved)
    return None


def crop_head(path: Path) -> Image.Image:
    with Image.open(path) as source:
        source = source.convert("RGBA")
        if source.size[0] >= 48 and source.size[1] >= 16:
            face = source.crop((8, 8, 16, 16))
            if source.size[1] >= 64 and source.size[0] >= 48:
                overlay = source.crop((40, 8, 48, 16))
                face.alpha_composite(overlay)
            return face.resize((CELL_SIZE, CELL_SIZE), Image.Resampling.NEAREST)
        return fit_texture(source)


def fit_texture(image: Image.Image) -> Image.Image:
    image = image.convert("RGBA")
    width, height = image.size
    if height > width and height % width == 0:
        image = image.crop((0, 0, width, width))
    width, height = image.size
    if width != height:
        side = min(width, height)
        left = (width - side) // 2
        top = (height - side) // 2
        image = image.crop((left, top, left + side, top + side))
    if image.size != (CELL_SIZE, CELL_SIZE):
        image = image.resize((CELL_SIZE, CELL_SIZE), Image.Resampling.NEAREST)
    return image


def item_texture_path(asset_root: Path, item_id: str) -> tuple[str, Path | Image.Image]:
    definition_path = asset_root / "items" / f"{item_id}.json"
    item_model: dict[str, Any] = {}
    if definition_path.is_file():
        try:
            item_model = json.loads(definition_path.read_text(encoding="utf-8")).get("model", {})
        except (OSError, json.JSONDecodeError):
            item_model = {}

    icon = special_icon(asset_root, item_id, find_special_model(item_model))
    if icon:
        return icon  # (stable sprite key, source PNG or generated 16×16 image)

    references = model_references(item_model)
    for model_id in references:
        if model_id.startswith(("minecraft:block/", "block/")):
            resolved_model = resolve_model(asset_root, model_id)
            rendered = render_block_model(asset_root, item_id, resolved_model) if resolved_model else None
            if rendered:
                return (f"generated/model/{item_id}", rendered)

        textures = model_textures(asset_root, model_id)
        priority = ("layer0", "all", "texture", "front", "side", "top", "end", "particle", "bottom", "cross", "stem", "0", "1")
        candidates = [textures[key] for key in priority if key in textures]
        candidates.extend(value for key, value in textures.items() if key not in priority)
        for texture in candidates:
            path = texture_file(asset_root, texture)
            if path:
                return (f"asset/{path.relative_to(asset_root / 'textures').as_posix()}", path)

    for folder in ("item", "block"):
        path = texture_file(asset_root, f"minecraft:{folder}/{item_id}")
        if path:
            return (f"asset/{path.relative_to(asset_root / 'textures').as_posix()}", path)

    fallback = texture_file(asset_root, "minecraft:block/barrier")
    if fallback:
        return ("asset/block/barrier.png", fallback)
    raise RuntimeError(f"No Minecraft texture or fallback exists for {item_id}")


def texture_to_icon(source: Path | Image.Image) -> Image.Image:
    if isinstance(source, Image.Image):
        return fit_texture(source.copy())
    with Image.open(source) as image:
        return fit_texture(image.copy())


def humanize(value: str) -> str:
    return " ".join(part[:1].upper() + part[1:] for part in value.replace("/", " ").replace("_", " ").split())


def version_key(version: str) -> tuple[int, int, int]:
    pieces = [int(piece) for piece in version.split(".")]
    return (pieces + [0, 0, 0])[:3]


def first_tag_item(tag_name: str, tags_root: Path, known_items: set[str], seen: set[str] | None = None) -> str | None:
    seen = set() if seen is None else seen
    if tag_name in seen:
        return None
    seen.add(tag_name)
    path = tags_root / f"{tag_name}.json"
    if not path.is_file():
        return None
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    for entry in document.get("values", []):
        value = entry.get("id") if isinstance(entry, dict) else entry
        if not isinstance(value, str):
            continue
        if value.startswith("#"):
            nested = value.split(":", 1)[-1]
            result = first_tag_item(nested, tags_root, known_items, seen)
            if result:
                return result
            continue
        item_id = value.split(":", 1)[-1]
        if item_id in known_items and item_id != "air":
            return item_id
    return None


def build(args: argparse.Namespace) -> None:
    asset_root = args.assets_root.resolve()
    source = json.loads(args.source_manifest.read_text(encoding="utf-8"))
    language = json.loads(args.language.read_text(encoding="utf-8"))
    language_en = json.loads(args.language_en.read_text(encoding="utf-8"))
    item_ids = [item_id for item_id in source["items"] if item_id != "air"]
    block_ids = set(source["blocks"])
    known_items = set(item_ids)

    sprite_index: dict[str, int] = {}
    sprites: list[Image.Image] = []
    items: list[dict[str, Any]] = []

    for item_id in item_ids:
        icon_key, icon_source = item_texture_path(asset_root, item_id)
        if icon_key not in sprite_index:
            sprite_index[icon_key] = len(sprites)
            sprites.append(texture_to_icon(icon_source))

        is_block = item_id in block_ids
        translation_key = f"{'block' if is_block else 'item'}.minecraft.{item_id}"
        name = language.get(translation_key, humanize(item_id))
        name_en = language_en.get(translation_key, humanize(item_id))
        items.append({
            "id": f"minecraft:{item_id}",
            "name": name,
            "nameEn": name_en,
            "type": "block" if is_block else "item",
            "introducedIn": source["itemIntroducedIn"].get(item_id, source["sourceVersion"]),
            "sprite": sprite_index[icon_key],
        })

    items.sort(key=lambda item: (item["name"].casefold(), item["id"]))
    item_by_short_id = {item["id"].split(":", 1)[1]: item for item in items}
    tags: list[dict[str, Any]] = []
    tags_root = args.tags_root.resolve()
    for tag in source.get("tags", []):
        tag_name = tag["id"]
        sample = first_tag_item(tag_name, tags_root, known_items)
        label = TAG_LABELS_DE.get(tag_name, humanize(tag_name))
        label_en = TAG_LABELS_EN.get(tag_name, humanize(tag_name))
        tags.append({
            "id": f"#minecraft:{tag_name}",
            "name": label,
            "nameEn": label_en,
            "introducedIn": tag.get("introducedIn", source["sourceVersion"]),
            "sampleItem": f"minecraft:{sample}" if sample else None,
            "sprite": item_by_short_id[sample]["sprite"] if sample and sample in item_by_short_id else None,
        })
    tags.sort(key=lambda tag: (tag["name"].casefold(), tag["id"]))

    atlas_columns = ATLAS_COLUMNS
    atlas_rows = math.ceil(len(sprites) / atlas_columns)
    atlas = Image.new("RGBA", (atlas_columns * CELL_SIZE, atlas_rows * CELL_SIZE), (0, 0, 0, 0))
    for index, sprite in enumerate(sprites):
        atlas.paste(sprite, ((index % atlas_columns) * CELL_SIZE, (index // atlas_columns) * CELL_SIZE))

    args.atlas_out.parent.mkdir(parents=True, exist_ok=True)
    args.catalog_out.parent.mkdir(parents=True, exist_ok=True)
    atlas.save(args.atlas_out, format="PNG", optimize=True)
    catalog = {
        "sourceVersion": source["sourceVersion"],
        "source": source["sources"],
        "availabilitySnapshots": source.get("availabilitySnapshots", []),
        "counts": {
            "items": len(items),
            "blockItems": sum(1 for item in items if item["type"] == "block"),
            "itemsOnly": sum(1 for item in items if item["type"] == "item"),
            "blocksWithoutItem": len(block_ids - known_items - {"air"}),
            "tags": len(tags),
        },
        "atlas": {
            "columns": atlas_columns,
            "rows": atlas_rows,
            "cellSize": CELL_SIZE,
            "spriteCount": len(sprites),
            "file": "assets/minecraft-picker-atlas.png",
        },
        "items": items,
        "tags": tags,
    }
    args.catalog_out.write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"Generated {len(items)} selectable items ({catalog['counts']['blockItems']} blocks) and {len(tags)} tags.")
    print(f"Atlas: {len(sprites)} sprites, {atlas.width}×{atlas.height}, {args.atlas_out.stat().st_size:,} bytes")
    print(f"Catalog: {args.catalog_out.stat().st_size:,} bytes")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets-root", type=Path, required=True, help="assets/minecraft directory from the 26.3 vanilla asset pack")
    parser.add_argument("--source-manifest", type=Path, default=Path("scripts/data/minecraft-picker-source.json"))
    parser.add_argument("--language", type=Path, required=True, help="Minecraft Java 26.3 lang/de_de.json")
    parser.add_argument("--language-en", type=Path, required=True, help="Minecraft Java 26.3 lang/en_us.json")
    parser.add_argument("--tags-root", type=Path, required=True, help="data/minecraft/tags/item directory from the 26.3 data pack")
    parser.add_argument("--catalog-out", type=Path, default=Path("src/minecraft-picker-catalog.json"))
    parser.add_argument("--atlas-out", type=Path, default=Path("src/assets/minecraft-picker-atlas.png"))
    build(parser.parse_args())


if __name__ == "__main__":
    main()
