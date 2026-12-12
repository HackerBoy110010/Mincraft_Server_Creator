"""Small, offline renderer for Minecraft's item/block model previews.

The application only bundles the generated sprite atlas. This helper bakes the
client's vanilla model geometry into 16×16 inventory-style icons at build time.
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

from PIL import Image, ImageChops, ImageDraw

CELL_SIZE = 16
FACE_NORMALS = {
    "down": (0.0, -1.0, 0.0),
    "up": (0.0, 1.0, 0.0),
    "north": (0.0, 0.0, -1.0),
    "south": (0.0, 0.0, 1.0),
    "west": (-1.0, 0.0, 0.0),
    "east": (1.0, 0.0, 0.0),
}
FACE_SHADE = {
    "down": 0.5,
    "up": 1.0,
    "north": 0.8,
    "south": 0.8,
    "west": 0.6,
    "east": 0.6,
}


def _face_corners(face: str, start: list[float], end: list[float]) -> list[tuple[float, float, float]]:
    x0, y0, z0 = start
    x1, y1, z1 = end
    corners = {
        "north": [(x0, y1, z0), (x1, y1, z0), (x1, y0, z0), (x0, y0, z0)],
        "south": [(x1, y1, z1), (x0, y1, z1), (x0, y0, z1), (x1, y0, z1)],
        "west": [(x0, y1, z0), (x0, y1, z1), (x0, y0, z1), (x0, y0, z0)],
        "east": [(x1, y1, z1), (x1, y1, z0), (x1, y0, z0), (x1, y0, z1)],
        "up": [(x0, y1, z0), (x1, y1, z0), (x1, y1, z1), (x0, y1, z1)],
        "down": [(x0, y0, z1), (x1, y0, z1), (x1, y0, z0), (x0, y0, z0)],
    }
    return corners[face]


def _default_uv(face: str, start: list[float], end: list[float]) -> list[float]:
    x0, y0, z0 = start
    x1, y1, z1 = end
    return {
        "north": [x0, 16 - y1, x1, 16 - y0],
        "south": [16 - x1, 16 - y1, 16 - x0, 16 - y0],
        "west": [z0, 16 - y1, z1, 16 - y0],
        "east": [16 - z1, 16 - y1, 16 - z0, 16 - y0],
        "up": [x0, z0, x1, z1],
        "down": [x0, 16 - z1, x1, 16 - z0],
    }[face]


def _rotate_axis(vector: tuple[float, float, float], axis: str, angle: float) -> tuple[float, float, float]:
    x, y, z = vector
    radians = math.radians(angle)
    cosine = math.cos(radians)
    sine = math.sin(radians)
    if axis == "x":
        return x, y * cosine - z * sine, y * sine + z * cosine
    if axis == "y":
        return x * cosine + z * sine, y, -x * sine + z * cosine
    return x * cosine - y * sine, x * sine + y * cosine, z


def _rotate_element(vector: tuple[float, float, float], rotation: Any) -> tuple[float, float, float]:
    if not isinstance(rotation, dict):
        return vector
    axis = rotation.get("axis")
    angle = rotation.get("angle")
    origin = rotation.get("origin", [8, 8, 8])
    if axis not in {"x", "y", "z"} or not isinstance(angle, (int, float)) or not isinstance(origin, list) or len(origin) != 3:
        return vector
    centered = tuple(vector[index] - float(origin[index]) for index in range(3))
    rotated = _rotate_axis(centered, axis, float(angle))
    return tuple(rotated[index] + float(origin[index]) for index in range(3))


def _rotate_display(vector: tuple[float, float, float], rotation: list[float]) -> tuple[float, float, float]:
    angles = (rotation + [0.0, 0.0, 0.0])[:3]
    # Minecraft's GUI transform applies yaw, then pitch, then roll.
    rotated = _rotate_axis(vector, "y", float(angles[1]))
    rotated = _rotate_axis(rotated, "x", float(angles[0]))
    return _rotate_axis(rotated, "z", float(angles[2]))


def _texture_reference(textures: dict[str, Any], value: Any) -> str | None:
    seen: set[str] = set()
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


def _texture_path(asset_root: Path, value: str | None) -> Path | None:
    if not value:
        return None
    if value.startswith("minecraft:"):
        value = value.removeprefix("minecraft:")
    elif ":" in value:
        return None
    if value.startswith("textures/"):
        value = value.removeprefix("textures/")
    path = asset_root / "textures" / (value if value.endswith(".png") else f"{value}.png")
    return path if path.is_file() else None


def _crop_uv(texture: Image.Image, uv: list[float]) -> Image.Image:
    width, height = texture.size
    left = max(0, min(width, round(float(uv[0]) * width / 16)))
    top = max(0, min(height, round(float(uv[1]) * height / 16)))
    right = max(left + 1, min(width, round(float(uv[2]) * width / 16)))
    bottom = max(top + 1, min(height, round(float(uv[3]) * height / 16)))
    patch = texture.crop((left, top, right, bottom))
    return patch if patch.size[0] and patch.size[1] else texture.copy()


def _tint_rgb(item_id: str, texture_id: str, tint_index: Any) -> tuple[int, int, int] | None:
    if not isinstance(tint_index, int) or tint_index < 0:
        return None
    short_id = item_id.split(":", 1)[-1]
    if short_id in {"grass_block", "grass", "short_grass", "tall_grass", "fern", "large_fern", "sugar_cane", "vine", "moss_block"} or "grass" in texture_id:
        return (127, 178, 56)
    if short_id.endswith("_leaves"):
        if short_id.startswith("birch_"):
            return (128, 167, 85)
        if short_id.startswith("spruce_"):
            return (97, 153, 97)
        return (88, 140, 58)
    return None


def _apply_tint(image: Image.Image, tint: tuple[int, int, int] | None) -> Image.Image:
    if tint is None:
        return image
    red, green, blue, alpha = image.split()
    channels = []
    for source, tint_value in zip((red, green, blue), tint):
        channels.append(source.point(lambda value, tint_value=tint_value: value * tint_value // 255))
    return Image.merge("RGBA", (*channels, alpha))


def _apply_shade(image: Image.Image, factor: float) -> Image.Image:
    if factor >= 0.999:
        return image
    red, green, blue, alpha = image.split()
    channels = [channel.point(lambda value, factor=factor: round(value * factor)) for channel in (red, green, blue)]
    return Image.merge("RGBA", (*channels, alpha))


def _map_texture_to_quad(patch: Image.Image, quad: list[tuple[float, float]], canvas_size: int) -> tuple[Image.Image, Image.Image]:
    width, height = patch.size
    x0, y0 = quad[0]
    x1, y1 = quad[1]
    x3, y3 = quad[3]
    dx1 = (x1 - x0) / max(1, width)
    dy1 = (y1 - y0) / max(1, width)
    dx2 = (x3 - x0) / max(1, height)
    dy2 = (y3 - y0) / max(1, height)
    determinant = dx1 * dy2 - dx2 * dy1
    layer = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))
    mask = Image.new("L", (canvas_size, canvas_size), 0)
    ImageDraw.Draw(mask).polygon(quad, fill=255)
    if abs(determinant) < 1e-8:
        return layer, mask
    a = dy2 / determinant
    b = -dx2 / determinant
    c = -dy1 / determinant
    d = dx1 / determinant
    offset_x = -(a * x0 + b * y0)
    offset_y = -(c * x0 + d * y0)
    layer = patch.transform(
        (canvas_size, canvas_size),
        Image.Transform.AFFINE,
        (a, b, offset_x, c, d, offset_y),
        resample=Image.Resampling.NEAREST,
    )
    return layer, mask


def render_block_model(asset_root: Path, item_id: str, model: dict[str, Any]) -> Image.Image | None:
    elements = model.get("elements")
    if not isinstance(elements, list) or not elements:
        return None

    textures = model.get("textures", {})
    display = model.get("display", {})
    gui = display.get("gui", {}) if isinstance(display, dict) else {}
    rotation = gui.get("rotation", [30, 225, 0]) if isinstance(gui, dict) else [30, 225, 0]
    scale = gui.get("scale", [0.625, 0.625, 0.625]) if isinstance(gui, dict) else [0.625, 0.625, 0.625]
    translation = gui.get("translation", [0, 0, 0]) if isinstance(gui, dict) else [0, 0, 0]
    if not isinstance(rotation, list) or len(rotation) != 3:
        rotation = [30, 225, 0]
    if not isinstance(scale, list) or len(scale) != 3:
        scale = [0.625, 0.625, 0.625]
    if not isinstance(translation, list) or len(translation) != 3:
        translation = [0, 0, 0]

    faces_to_draw: list[tuple[float, list[tuple[float, float]], Image.Image]] = []
    for element in elements:
        if not isinstance(element, dict):
            continue
        start = element.get("from")
        end = element.get("to")
        faces = element.get("faces")
        if not isinstance(start, list) or len(start) != 3 or not isinstance(end, list) or len(end) != 3 or not isinstance(faces, dict):
            continue
        start = [float(value) for value in start]
        end = [float(value) for value in end]
        for side, face_data in faces.items():
            if side not in FACE_NORMALS or not isinstance(face_data, dict):
                continue
            texture_id = _texture_reference(textures, face_data.get("texture"))
            texture_path = _texture_path(asset_root, texture_id)
            if not texture_path:
                continue
            corners = [_rotate_element(point, element.get("rotation")) for point in _face_corners(side, start, end)]
            normal = _rotate_element(FACE_NORMALS[side], {**element.get("rotation", {}), "origin": [0, 0, 0]} if isinstance(element.get("rotation"), dict) else None)
            normal = _rotate_display(normal, rotation)
            if normal[2] <= 1e-6:
                continue

            displayed = []
            for point in corners:
                centered = (point[0] - 8, point[1] - 8, point[2] - 8)
                transformed = _rotate_display(centered, rotation)
                transformed = tuple(transformed[index] * float(scale[index]) + float(translation[index]) for index in range(3))
                displayed.append((8 + transformed[0], 8 - transformed[1], transformed[2]))
            depth = sum(point[2] for point in displayed) / len(displayed)

            try:
                with Image.open(texture_path) as texture_file_image:
                    texture = texture_file_image.convert("RGBA")
            except OSError:
                continue
            uv = face_data.get("uv", _default_uv(side, start, end))
            if not isinstance(uv, list) or len(uv) != 4:
                uv = _default_uv(side, start, end)
            patch = _crop_uv(texture, uv)
            face_rotation = int(face_data.get("rotation", 0) or 0) % 360
            if face_rotation == 90:
                patch = patch.transpose(Image.Transpose.ROTATE_270)
            elif face_rotation == 180:
                patch = patch.transpose(Image.Transpose.ROTATE_180)
            elif face_rotation == 270:
                patch = patch.transpose(Image.Transpose.ROTATE_90)
            tint = _tint_rgb(item_id, texture_id or "", face_data.get("tintindex"))
            patch = _apply_tint(patch, tint)
            shaded = element.get("shade", True) and model.get("ambientocclusion", True)
            shade_direction = element.get("shade_direction_override", side)
            patch = _apply_shade(patch, FACE_SHADE.get(shade_direction, 0.8) if shaded else 1.0)
            quad = [(point[0], point[1]) for point in displayed]
            layer, mask = _map_texture_to_quad(patch, quad, CELL_SIZE)
            layer.putalpha(ImageChops.multiply(layer.getchannel("A"), mask))
            faces_to_draw.append((depth, quad, layer))

    if not faces_to_draw:
        return None
    # Camera is on +Z, so paint distant faces first. The source textures stay
    # nearest-neighbour pixel art while the block silhouettes follow model geometry.
    faces_to_draw.sort(key=lambda entry: entry[0])
    result = Image.new("RGBA", (CELL_SIZE, CELL_SIZE), (0, 0, 0, 0))
    for _, _, layer in faces_to_draw:
        result.alpha_composite(layer)
    return result
