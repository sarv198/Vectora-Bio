"""Answers computed once at build time, served instead of recomputing on a slow host.

The site's analyses run on a fixed dataset, and nearly every visit asks the default question for
some compound or gene. ``scripts/precompute_api.py`` runs those default requests through this
API on a fast machine, recording each successful response here as gzipped JSON. A small host
(0.1 CPU on Render's free plan) then answers them by reading a file instead of spending seconds
computing, and custom parameters still compute live.

Responses are keyed by an endpoint name plus the request's canonical parameters (the validated
body with defaults filled in, or the path and query values), so a request that differs only in
omitted defaults still matches. The manifest records the sizes of the processed data files the
answers came from; if the data changes and the answers were not rebuilt, they are ignored.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import tempfile
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import Any

from fastapi import Request, Response
from pydantic import BaseModel

from app.config import Settings, get_settings

logger = logging.getLogger(__name__)

MANIFEST = "manifest.json"

# Edge caching for GET answers: browsers keep them 5 minutes, the CDN in front of the API
# (Vercel, when the site proxies /api) keeps them a day and may serve a stale copy for a week
# while it refreshes. The data only changes on a redeploy.
GET_CACHE_HEADERS = {
    "Cache-Control": "public, max-age=300",
    "CDN-Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
}


def canonical_key(kind: str, params: dict[str, Any]) -> str:
    payload = json.dumps([kind, params], sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(payload.encode()).hexdigest()[:40]


def data_fingerprint(processed_dir: Path) -> dict[str, int]:
    """Sizes of the processed data files the answers depend on."""
    if not processed_dir.is_dir():
        return {}
    return {
        path.relative_to(processed_dir).as_posix(): path.stat().st_size
        for path in sorted(processed_dir.rglob("*.parquet"))
    }


class Precomputed:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._dir: Path | None = None
        self._record_dir: Path | None = settings.precompute_record_dir
        directory = settings.precomputed_dir
        if directory is None:
            return
        manifest_path = directory / MANIFEST
        if not manifest_path.is_file():
            logger.warning("PRECOMPUTED_DIR %s has no %s; computing everything live.", directory, MANIFEST)
            return
        manifest = json.loads(manifest_path.read_text())
        if manifest.get("data") != data_fingerprint(settings.processed_dir):
            logger.warning("Precomputed answers in %s were built from different data; ignoring them.", directory)
            return
        self._dir = directory
        logger.info("Serving %s precomputed answers from %s", manifest.get("entries", "?"), directory)

    @property
    def enabled(self) -> bool:
        return self._dir is not None

    def _path(self, root: Path, kind: str, params: dict[str, Any]) -> Path:
        return root / kind / f"{canonical_key(kind, params)}.json.gz"

    def serve(
        self,
        kind: str,
        params: dict[str, Any],
        request: Request,
        compute: Callable[[], BaseModel | list[BaseModel]],
        cache: bool = False,
    ) -> Response:
        """The precomputed answer when there is one, else ``compute()`` serialized as JSON.

        ``cache`` marks the answer cacheable by browsers and the CDN (GET endpoints only).
        """
        headers = dict(GET_CACHE_HEADERS) if cache else {}
        if self._dir is not None:
            path = self._path(self._dir, kind, params)
            if path.is_file():
                data = path.read_bytes()
                headers["X-Precomputed"] = "1"
                if "gzip" in request.headers.get("accept-encoding", "").lower():
                    headers.update({"Content-Encoding": "gzip", "Vary": "Accept-Encoding"})
                    return Response(content=data, media_type="application/json", headers=headers)
                return Response(content=gzip.decompress(data), media_type="application/json", headers=headers)

        result = compute()
        if isinstance(result, list):
            body = ("[" + ",".join(item.model_dump_json() for item in result) + "]").encode()
        else:
            body = result.model_dump_json().encode()
        if self._record_dir is not None:
            self._record(kind, params, body)
        return Response(content=body, media_type="application/json", headers=headers)

    def _record(self, kind: str, params: dict[str, Any], body: bytes) -> None:
        path = self._path(self._record_dir, kind, params)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".part")
        with os.fdopen(fd, "wb") as handle:
            handle.write(gzip.compress(body, compresslevel=9, mtime=0))
        os.replace(tmp, path)


@lru_cache
def get_precomputed() -> Precomputed:
    return Precomputed(get_settings())
