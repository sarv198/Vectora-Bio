"""Cell Painting microscopy fields, rendered on demand (a Vercel Python Function).

    GET /api/images?plate=BR00117010&well=F08&field=5&channels=DNA,ER,Mito&size=540&ref=H18
    GET /api/images?plate=...&well=...&channels=DNA&size=360&grayscale=true

Fetches only the channel TIFFs of the one well and field asked for (plus the reference well,
normally a same-plate negative control) from the public Cell Painting Gallery on AWS, renders
them exactly as the original API did (backend/app/data/cell_images.py), and returns a PNG.
Responses are marked cacheable, so Vercel's CDN renders each image once and serves it to every
later viewer. Only the plates listed in _plates.json (written by scripts/export_static.py) can
be requested, so the function cannot be used to fetch arbitrary files.

Display ranges: each channel is offset by its own background (10th percentile) and scaled by the
span (10th to 99.8th percentile) of the reference well, so a perturbation and its control share
one intensity scale and brightness differences between them are real.
"""

from __future__ import annotations

import io
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler
from pathlib import Path

import numpy as np
from PIL import Image

CONFIG = json.loads(Path(__file__).with_name("_plates.json").read_text())
BUCKET_URL: str = CONFIG["bucket_url"]
PREFIX: str = CONFIG["prefix"]
PLATES: dict[str, str] = CONFIG["plates"]

CHANNEL_INDEX = {"Mito": 1, "AGP": 2, "RNA": 3, "ER": 4, "DNA": 5, "Brightfield": 8}
CHANNEL_COLORS: dict[str, tuple[float, float, float]] = {
    "DNA": (0.20, 0.45, 1.00),
    "ER": (0.10, 0.95, 0.25),
    "RNA": (1.00, 0.80, 0.05),
    "AGP": (1.00, 0.20, 0.85),
    "Mito": (1.00, 0.18, 0.08),
    "Brightfield": (1.00, 1.00, 1.00),
}
FIELDS = range(1, 10)
ALLOWED_SIZES = (270, 360, 540, 1080)
BACKGROUND_PERCENTILE, HIGH_PERCENTILE = 10.0, 99.8
TIMEOUT_S = 30
WELL = re.compile(r"^([A-P])(\d{1,2})$")

# Decoded fields kept between requests while this instance stays warm (2.3 MB each as uint16).
_CACHE: OrderedDict[str, np.ndarray] = OrderedDict()
_CACHE_SIZE = 48
_LOCK = threading.Lock()
_POOL = ThreadPoolExecutor(max_workers=6)


class ImageError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def parse_well(well: str) -> tuple[int, int]:
    match = WELL.match(well.strip().upper())
    if not match or not 1 <= int(match.group(2)) <= 24:
        raise ImageError(422, "invalid_query", f"Invalid well {well!r}; expected e.g. 'A01'.")
    return ord(match.group(1)) - ord("A") + 1, int(match.group(2))


def image_filename(well: str, field: int, channel: str) -> str:
    row, col = parse_well(well)
    return f"r{row:02d}c{col:02d}f{field:02d}p01-ch{CHANNEL_INDEX[channel]}sk1fk1fl1.tiff"


def contrast_limits(image: np.ndarray) -> tuple[float, float]:
    low, high = np.percentile(image, [BACKGROUND_PERCENTILE, HIGH_PERCENTILE])
    return float(low), float(max(high, low + 1.0))


def display_range(own: tuple[float, float], reference: tuple[float, float]) -> tuple[float, float]:
    span = reference[1] - reference[0]
    return own[0], own[0] + max(span, 1.0)


def scale_full(image: np.ndarray, low: float, high: float) -> np.ndarray:
    scaled = image.astype(np.float32)
    scaled -= low
    scaled /= high - low
    np.clip(scaled, 0.0, 1.0, out=scaled)
    return scaled


def downsample(scaled: np.ndarray, size: int) -> np.ndarray:
    if scaled.shape[0] == size:
        return scaled
    return np.asarray(Image.fromarray(scaled).resize((size, size), Image.Resampling.BOX), dtype=np.float32)


def add_channel(rgb: np.ndarray | None, scaled: np.ndarray, color: tuple[float, float, float]) -> np.ndarray:
    if rgb is None:
        rgb = np.zeros((*scaled.shape, 3), dtype=np.float32)
    for k, weight in enumerate(np.asarray(color, dtype=np.float32)):
        rgb[..., k] += scaled * weight
    return rgb


def encode_png(rgb: np.ndarray) -> bytes:
    np.clip(rgb, 0.0, 1.0, out=rgb)
    rgb *= 255
    buffer = io.BytesIO()
    Image.fromarray(rgb.astype(np.uint8)).save(buffer, format="PNG", compress_level=6)
    return buffer.getvalue()


def fetch(url: str, attempts: int = 3) -> bytes:
    """GET from the gallery, retrying transient failures; a missing object fails at once."""
    for attempt in range(1, attempts + 1):
        try:
            with urllib.request.urlopen(url, timeout=TIMEOUT_S) as response:  # noqa: S310 (allowlisted bucket)
                return response.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 404):
                message = f"Image not found in the Cell Painting Gallery ({exc.code})."
                raise ImageError(404, "not_found", message) from exc
            if attempt == attempts or exc.code < 500:
                raise ImageError(503, "images_unavailable", f"Cell Painting Gallery returned HTTP {exc.code}.") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            if attempt == attempts:
                raise ImageError(503, "images_unavailable", "Could not reach the Cell Painting Gallery.") from exc
        time.sleep(0.5 * attempt)
    raise AssertionError("unreachable")


def load_field(plate: str, well: str, field: int, channel: str) -> np.ndarray:
    name = image_filename(well, field, channel)
    key = f"{plate}/{name}"
    with _LOCK:
        if key in _CACHE:
            _CACHE.move_to_end(key)
            return _CACHE[key]
    data = fetch(f"{BUCKET_URL}/{PREFIX}{PLATES[plate]}/Images/{name}")
    try:
        with Image.open(io.BytesIO(data)) as image:
            array = np.asarray(image)
    except OSError as exc:
        raise ImageError(503, "images_unavailable", f"Could not decode {name}.") from exc
    with _LOCK:
        _CACHE[key] = array
        while len(_CACHE) > _CACHE_SIZE:
            _CACHE.popitem(last=False)
    return array


def render(plate: str, well: str, field: int, channels: list[str], size: int, reference: str | None,
           grayscale: bool) -> bytes:
    if plate not in PLATES:
        raise ImageError(404, "not_found", f"Plate {plate!r} is not part of the dataset.")
    well = well.strip().upper()
    reference = (reference or well).strip().upper()
    parse_well(well)
    parse_well(reference)
    if field not in FIELDS:
        raise ImageError(422, "invalid_query", f"Field must be 1-9, got {field}.")
    if size not in ALLOWED_SIZES:
        raise ImageError(422, "invalid_query", f"Size must be one of {ALLOWED_SIZES}.")
    unknown = [c for c in channels if c not in CHANNEL_INDEX]
    if unknown or not channels:
        raise ImageError(422, "invalid_query", f"Unknown channel(s) {unknown}; choose from {list(CHANNEL_INDEX)}.")
    if grayscale and len(channels) != 1:
        raise ImageError(422, "invalid_query", "Grayscale rendering takes exactly one channel.")

    jobs = [(plate, well, field, c) for c in channels]
    if reference != well:
        jobs += [(plate, reference, field, c) for c in channels]
    fields = dict(zip(jobs, _POOL.map(lambda job: load_field(*job), jobs), strict=True))

    rgb = None
    for c in channels:
        image = fields[(plate, well, field, c)].astype(np.float32)
        own = contrast_limits(image)
        ref = own if reference == well else contrast_limits(fields[(plate, reference, field, c)].astype(np.float32))
        low, high = display_range(own, ref)
        color = (1.0, 1.0, 1.0) if grayscale else CHANNEL_COLORS[c]
        rgb = add_channel(rgb, downsample(scale_full(image, low, high), size), color)
    return encode_png(rgb)


def _flag(value: str | None) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes"}


class handler(BaseHTTPRequestHandler):  # noqa: N801 (Vercel looks for this name)
    def do_GET(self) -> None:  # noqa: N802
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        first = lambda name, default=None: (query.get(name) or [default])[0]  # noqa: E731
        try:
            try:
                field = int(first("field", "5"))
                size = int(first("size", "540"))
            except ValueError as exc:
                raise ImageError(422, "invalid_query", "field and size must be integers.") from exc
            png = render(
                plate=str(first("plate", "")),
                well=str(first("well", "")),
                field=field,
                channels=[c.strip() for c in str(first("channels", "DNA,ER,Mito")).split(",") if c.strip()],
                size=size,
                reference=first("ref"),
                grayscale=_flag(first("grayscale")),
            )
        except ImageError as exc:
            self._json(exc.status, {"error": exc.code, "message": exc.message, "details": {}})
            return
        except Exception:  # noqa: BLE001
            self._json(500, {"error": "internal_error", "message": "The image could not be rendered.", "details": {}})
            return
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(png)))
        # One URL always renders the same pixels: browsers keep it a week, Vercel's CDN a year.
        self.send_header("Cache-Control", "public, max-age=604800, immutable")
        self.send_header("CDN-Cache-Control", "public, max-age=31536000")
        self.end_headers()
        self.wfile.write(png)

    def _json(self, status: int, body: dict) -> None:
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)
