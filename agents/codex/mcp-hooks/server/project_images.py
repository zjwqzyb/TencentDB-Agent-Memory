"""Validate explicitly supplied images before a task mutation."""
import base64
import hashlib
import os
import stat
from pathlib import Path
from typing import NamedTuple

MAX_BYTES = 20 * 1024 * 1024
MAX_IMAGES = 8


class InvalidImage(ValueError):
    definite_rejection = True


class Image(NamedTuple):
    name: str
    data: bytes
    sha256: str


def read_image_file(path, remaining):
    if not isinstance(path, str) or not os.path.isabs(path) or "\x00" in path:
        raise InvalidImage("Provide an absolute path to the selected image")
    try:
        if not stat.S_ISREG(os.stat(path).st_mode):
            raise InvalidImage("Image path must identify a regular file")
        flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(path, flags)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise InvalidImage("Image path must identify a regular file")
            if info.st_size > remaining:
                raise InvalidImage("Combined image size exceeds 20 MiB")
            return source.read(remaining + 1)
    except OSError:
        raise InvalidImage("Selected image file cannot be opened") from None


def matches_format(name, data):
    ext = Path(name).suffix.lower()
    if ext == ".png":
        return data.startswith(b"\x89PNG\r\n\x1a\n")
    if ext in (".jpg", ".jpeg"):
        return data.startswith(b"\xff\xd8\xff")
    if ext == ".gif":
        return data.startswith((b"GIF87a", b"GIF89a"))
    return ext == ".webp" and data.startswith(b"RIFF") and data[8:12] == b"WEBP"


def prepare_images(items):
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_IMAGES:
        raise InvalidImage("Provide 1 to 8 images")
    result = []
    remaining = MAX_BYTES
    for item in items:
        if not isinstance(item, dict) or set(item) not in (
            {"path"}, {"path", "name"}, {"name", "data_base64"}
        ):
            raise InvalidImage("Use path or name and data_base64 for each image")
        if "path" in item:
            data = read_image_file(item["path"], remaining)
            name = item.get("name", os.path.basename(item["path"]))
        else:
            encoded = item["data_base64"]
            if not isinstance(encoded, str) or len(encoded) > 4 * ((remaining + 2) // 3):
                raise InvalidImage("Invalid base64 or combined image size exceeds 20 MiB")
            try:
                data = base64.b64decode(encoded, validate=True)
            except ValueError:
                raise InvalidImage("Invalid base64 image") from None
            name = item["name"]
        if len(data) > remaining:
            raise InvalidImage("Combined image size exceeds 20 MiB")
        if (not isinstance(name, str) or not name.strip() or not name.isprintable()
                or "/" in name or "\\" in name or len(name.encode("utf-8")) > 255):
            raise InvalidImage("Invalid image filename")
        if not matches_format(name, data):
            raise InvalidImage("Image content must match its PNG, JPEG, GIF or WebP filename")
        result.append(Image(name, data, hashlib.sha256(data).hexdigest()))
        remaining -= len(data)
    return result
