"""The Vercel image function (frontend/api/images.py) renders exactly what the API renders."""

import importlib.util
import io
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from app.data.cell_images import CellImageSource

FUNCTION = Path(__file__).resolve().parents[2] / "frontend" / "api" / "images.py"


def _tiff(seed: int) -> bytes:
    rng = np.random.default_rng(seed)
    data = rng.integers(200, 4000, size=(1080, 1080), dtype=np.uint16)
    buffer = io.BytesIO()
    Image.fromarray(data).save(buffer, format="TIFF")
    return buffer.getvalue()


@pytest.fixture
def function(monkeypatch):
    if not (FUNCTION.parent / "_plates.json").is_file():
        pytest.skip("frontend/api/_plates.json is written by scripts/export_static.py")
    spec = importlib.util.spec_from_file_location("images_function", FUNCTION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "PLATES", {"PLATE1": "PLATE1__2020-Measurement1"})
    module._CACHE.clear()
    return module


def _fake_fetch(url: str) -> bytes:
    if "list-type" in url:
        return b"<ListBucketResult><Prefix>p/PLATE1__2020-Measurement1/</Prefix></ListBucketResult>"
    # Deterministic pixels per file, different for each well and channel.
    return _tiff(sum(map(ord, url.rsplit("/", 1)[-1])))


@pytest.mark.parametrize(
    ("channels", "size", "ref", "grayscale"),
    [(["DNA", "ER", "Mito"], 540, "B02", False), (["AGP"], 360, "B02", True), (["DNA", "RNA"], 270, None, False)],
)
def test_function_matches_the_api_pixel_for_pixel(settings, monkeypatch, function, channels, size, ref, grayscale):
    source = CellImageSource(settings)
    monkeypatch.setattr(source, "_fetch", _fake_fetch)
    monkeypatch.setattr(function, "fetch", _fake_fetch)
    expected = source.render("PLATE1", "A01", 5, channels, size=size, reference_well=ref, grayscale=grayscale)
    actual = function.render("PLATE1", "A01", 5, channels, size, ref, grayscale)
    assert np.array_equal(np.asarray(Image.open(io.BytesIO(actual))), np.asarray(Image.open(io.BytesIO(expected))))


def test_function_rejects_unknown_plates_and_bad_input(function):
    for kwargs in (
        {"plate": "ELSEWHERE", "well": "A01"},
        {"plate": "PLATE1", "well": "Z99"},
        {"plate": "PLATE1", "well": "A01", "field": 12},
        {"plate": "PLATE1", "well": "A01", "channels": ["Nope"]},
    ):
        args = {"field": 5, "channels": ["DNA"], "size": 540, "reference": None, "grayscale": False, **kwargs}
        with pytest.raises(function.ImageError):
            function.render(**args)
