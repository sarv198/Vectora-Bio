"""Export everything the website shows as static files, so it runs without an API server.

The analyses run on a fixed dataset, so every answer the site can ask for is computed here, once,
by the same FastAPI code (in-process, on this machine), and written as gzipped JSON under
frontend/public/data/. Vercel then serves the site and its data from its CDN; the only code that
runs on demand is the small image function in frontend/api/images.py.

What is exported:
  meta.json                     counts shown in the sidebar and on the overview, build date
  compounds.json.gz             compound list (search, pickers)
  genes.json.gz                 genetic reagent list
  gene-details.json.gz          gene pages, by gene id (and a lowercase symbol lookup)
  evaluation.json.gz            benchmark results (re-run here with the default seed)
  plates.json.gz, plates/*.json.gz      plate list and layouts
  compounds/<id>.json.gz        per compound: detail, profile overview, and every preset of
                                similarity, drug-to-gene (both rankings) and MoA
  genes/<id>.json.gz            per genetic reagent: profile overview and every rescue preset
  profiles.bin, profiles.json   consensus profiles (float32) and feature-to-map-cell index, so the
                                browser can compare any two perturbations
  compare-check.json            reference comparisons from the API, for the frontend's tests
  ../../api/_plates.json        plate -> image folder in the Cell Painting Gallery (image function)

Presets are defined in frontend/lib/presets.json (shared with the site).

Usage, from vectora-bio/ (no database server needed; metadata comes from data/processed/metadata):
    backend\\.venv\\Scripts\\python.exe scripts/export_static.py [--workers N]
Re-run it whenever data/processed, the presets or the analysis code change, then commit
frontend/public/data and frontend/api/_plates.json.
"""

from __future__ import annotations

import argparse
import gzip
import itertools
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import UTC, datetime
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
FRONTEND = PROJECT / "frontend"
OUT = FRONTEND / "public" / "data"
PRESETS = json.loads((FRONTEND / "lib" / "presets.json").read_text())
ENV = {"PERSIST_ANALYSIS_RUNS": "false", "EVALUATION_RUNS_ENABLED": "false"}

_SAFE = re.compile(r"[^A-Za-z0-9._-]")


def safe_name(identifier: str) -> str:
    """File name for an id; the site computes the same (lib/staticData.ts)."""
    return _SAFE.sub("_", identifier)


def variant_key(params: dict) -> str:
    """Key of one preset combination; the site computes the same (lib/presets.ts)."""
    parts = []
    for key in sorted(params):
        value = params[key]
        if value is None:
            text = "all"
        elif isinstance(value, bool):
            text = "1" if value else "0"
        elif isinstance(value, (list, tuple)):
            text = "+".join(str(v) for v in value)
        elif isinstance(value, float) and value.is_integer():
            text = str(int(value))
        else:
            text = str(value)
        parts.append(f"{key}={text}")
    return "|".join(parts)


def combos(spec: dict) -> list[dict]:
    keys = [k for k in spec if not k.startswith("_")]
    return [dict(zip(keys, values, strict=True)) for values in itertools.product(*(spec[k] for k in keys))]


# Request bodies the site sends; presets override their parameters.
def similarity_body(c: str, p: dict) -> dict:
    return {"compound_id": c, "top_k": p["top_k"], "annotated_only": p["annotated_only"]}


def match_body(c: str, p: dict) -> dict:
    return {"compound_id": c, "top_k": p["top_k"], "perturbation_types": p["perturbation_types"],
            "use_absolute_similarity": True}


def prioritize_body(c: str, p: dict) -> dict:
    return {**match_body(c, p), "neighbor_weight": p["neighbor_weight"], "n_neighbors": 10}


def moa_body(c: str, p: dict) -> dict:
    return {"compound_id": c, "top_k": p["top_k"], "n_neighbors": 10}


def rescue_body(g: str, p: dict) -> dict:
    return {"perturbation_id": g, "top_k": p["top_k"], "subtract_matched_controls": True,
            "exclude_weak_responses": True, "min_response_percentile": 0.95,
            "exclude_stress_like": p["exclude_stress_like"]}


# ------------------------------------------------------------------------------- workers
_client = None


def _init_worker(env: dict) -> None:
    global _client
    os.environ.update(env)
    sys.path.insert(0, str(PROJECT / "backend"))
    os.chdir(PROJECT / "backend")
    logging.disable(logging.WARNING)
    from fastapi.testclient import TestClient

    from app.main import create_app

    _client = TestClient(create_app())
    _client.__enter__()


def _run(task: tuple) -> tuple:
    group, ident, kind, key, method, path, payload = task
    response = _client.post(path, json=payload) if method == "POST" else _client.get(path, params=payload)
    body = response.json() if response.status_code == 200 else None
    return group, ident, kind, key, response.status_code, body


def _pool(workers: int, env: dict, tasks: list[tuple], label: str) -> list[tuple]:
    results, started = [], time.time()
    with ProcessPoolExecutor(workers, initializer=_init_worker, initargs=(env,)) as pool:
        futures = [pool.submit(_run, task) for task in tasks]
        for i, future in enumerate(as_completed(futures), 1):
            results.append(future.result())
            if i % 1000 == 0 or i == len(futures):
                print(f"  {label}: {i}/{len(futures)} ({time.time() - started:.0f}s)", flush=True)
    return results


# ------------------------------------------------------------------------------- output
def write_json(path: Path, data, compress: bool = True) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode()
    payload = gzip.compress(raw, compresslevel=9, mtime=0) if compress else raw
    path.write_bytes(payload)
    return len(payload)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--workers", type=int, default=max(1, min(8, (os.cpu_count() or 2) - 1)))
    args = parser.parse_args()
    started = time.time()

    # A throwaway database with the metadata and freshly re-run benchmarks.
    db_dir = Path(tempfile.mkdtemp(prefix="vb-export-"))
    env = {**ENV, "DATABASE_URL": f"sqlite:///{(db_dir / 'metadata.db').as_posix()}"}
    os.environ.update(env)
    sys.path.insert(0, str(PROJECT / "backend"))
    os.chdir(PROJECT / "backend")
    logging.disable(logging.WARNING)
    from fastapi.testclient import TestClient

    from app.config import get_settings
    from app.core.phenotype_map import _cell_keys
    from app.data.cell_images import CellImageSource
    from app.data.profile_store import MODALITY_COLUMN, get_profile_store
    from app.db.session import init_db
    from app.main import create_app
    from app.pipeline import evaluate as evaluate_pipeline
    from app.pipeline.import_metadata import import_metadata
    from app.schemas.common import ProfileType

    init_db()
    metadata = PROJECT / "data" / "processed" / "metadata"
    for kind, name in (("compounds", "compound_metadata.parquet"), ("genetic", "genetic_metadata.parquet")):
        import_metadata(str(metadata / name), kind)
    print("Re-running the benchmarks (default seed) ...", flush=True)
    evaluate_pipeline.main([])

    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    sizes: dict[str, int] = {}

    with TestClient(create_app()) as client:
        def get(path, **params):
            response = client.get(path, params=params or None)
            response.raise_for_status()
            return response.json()

        health = get("/api/health")
        compounds_page = get("/api/compounds", limit=500)
        genes_page = get("/api/genes", limit=500)
        assert compounds_page["total"] == len(compounds_page["items"]), "more than 500 compounds"
        assert genes_page["total"] == len(genes_page["items"]), "more than 500 genetic reagents"
        compounds = compounds_page["items"]
        genes = genes_page["items"]
        sizes["compounds"] = write_json(OUT / "compounds.json.gz", compounds)
        sizes["genes"] = write_json(OUT / "genes.json.gz", genes)

        gene_ids = sorted({g["gene_id"] for g in genes if g.get("gene_id")})
        details = {gid: get(f"/api/genes/{gid}") for gid in gene_ids}
        symbols = {str(g["gene_symbol"]).lower(): g["gene_id"] for g in genes if g.get("gene_symbol")}
        sizes["gene-details"] = write_json(OUT / "gene-details.json.gz", {"by_id": details, "by_symbol": symbols})

        sizes["evaluation"] = write_json(OUT / "evaluation.json.gz", get("/api/evaluation"))
        plates = get("/api/plates")
        sizes["plates"] = write_json(OUT / "plates.json.gz", plates)
        for plate in plates:
            write_json(OUT / "plates" / f"{safe_name(plate['plate'])}.json.gz", get(f"/api/plates/{plate['plate']}"))

    # Analyses and overviews, in parallel.
    compound_ids = sorted({c["compound_id"] for c in compounds})
    genetic_ids = sorted({g["perturbation_id"] for g in genes})
    tasks = []
    for c in compound_ids:
        tasks.append(("compound", c, "detail", "", "GET", f"/api/compounds/{c}", None))
        tasks.append(("compound", c, "overview", "", "GET", f"/api/profiles/compound/{c}", None))
        for p in combos(PRESETS["similarity"]):
            tasks.append(("compound", c, "similarity", variant_key(p), "POST", "/api/similarity/compounds",
                          similarity_body(c, p)))
        for p in combos(PRESETS["targets"]):
            tasks.append(("compound", c, "targets_prioritize", variant_key(p), "POST", "/api/targets/prioritize",
                          prioritize_body(c, p)))
        for p in combos({k: v for k, v in PRESETS["targets"].items() if k != "neighbor_weight"}):
            tasks.append(("compound", c, "targets_match", variant_key(p), "POST", "/api/targets/match",
                          match_body(c, p)))
        for p in combos(PRESETS["moa"]):
            tasks.append(("compound", c, "moa", variant_key(p), "POST", "/api/moa/infer", moa_body(c, p)))
    for g in genetic_ids:
        tasks.append(("genetic", g, "overview", "", "GET", f"/api/profiles/genetic/{g}", None))
        for p in combos(PRESETS["rescue"]):
            tasks.append(("genetic", g, "rescue", variant_key(p), "POST", "/api/rescue/search", rescue_body(g, p)))
    print(f"{len(compound_ids)} compounds, {len(genetic_ids)} genetic reagents: {len(tasks)} requests, "
          f"{args.workers} workers", flush=True)
    results = _pool(args.workers, env, tasks, "answers")

    bundles: dict[tuple[str, str], dict] = {}
    failures = []
    for group, ident, kind, key, status, body in results:
        bundle = bundles.setdefault((group, ident), {"analyses": {}})
        if kind in ("detail", "overview"):
            bundle[kind] = body if status == 200 else {"error_status": status}
        elif status == 200:
            bundle["analyses"].setdefault(kind, {})[key] = body
        else:
            bundle["analyses"].setdefault(kind, {})[key] = {"error_status": status}
            failures.append((kind, ident, key, status))
    names = {}
    total = 0
    for (group, ident), bundle in bundles.items():
        name = safe_name(ident)
        assert names.setdefault((group, name), ident) == ident, f"file name clash for {ident}"
        folder = "compounds" if group == "compound" else "genes"
        total += write_json(OUT / folder / f"{name}.json.gz", bundle)
    sizes["bundles"] = total

    # Consensus profiles for comparisons in the browser.
    import numpy as np

    store = get_profile_store()
    features = None
    vectors, index, controls, control_keys = [], [], [], {}
    for profile_type, ids in ((ProfileType.COMPOUND, compound_ids), (ProfileType.GENETIC, genetic_ids)):
        frame = store.load(profile_type)
        columns = store.feature_columns(profile_type)
        features = features or list(columns)
        assert set(columns) == set(features), "compound and genetic profiles have different features"
        for ident in ids:
            rows = frame[frame["perturbation_id"] == ident]
            if rows.empty:
                continue
            vector = rows[features].median().astype(np.float64)
            cell_line, timepoint = str(rows["cell_line"].iloc[0]), float(rows["timepoint"].iloc[0])
            modality = rows[MODALITY_COLUMN].dropna().iloc[0] if MODALITY_COLUMN in rows else None
            ckey = (cell_line, timepoint, None if modality is None else str(modality))
            if ckey not in control_keys:
                control = store.control_consensus(cell_line, timepoint, ckey[2])
                control_keys[ckey] = len(controls)
                controls.append(control.reindex(features).fillna(0.0).to_numpy(np.float64))
            index.append({"type": profile_type.value, "id": ident, "control": control_keys[ckey]})
            vectors.append(vector.to_numpy(np.float64))
    matrix = np.vstack(vectors + controls).astype("<f4")
    (OUT / "profiles.bin").write_bytes(matrix.tobytes())
    cells: dict[tuple[str, str], list[int]] = {}
    for i, name in enumerate(features):
        for key in _cell_keys(str(name)):
            cells.setdefault(key, []).append(i)
    sizes["profiles.bin"] = matrix.nbytes
    write_json(OUT / "profiles.json", {
        "n_features": len(features),
        "profiles": index,
        "n_controls": len(controls),
        "cells": [{"compartment": k[0], "channel": k[1], "features": v} for k, v in cells.items()],
    }, compress=False)

    # Reference comparisons for the frontend tests (computed by the API).
    rng = np.random.default_rng(0)
    checks = []
    with TestClient(create_app()) as client:
        for subtract in (False, True):
            for _ in range(6):
                a = str(rng.choice(compound_ids))
                b = str(rng.choice(genetic_ids if subtract else compound_ids))
                first, second = (("genetic", b), ("compound", a)) if subtract else (("compound", a), ("compound", b))
                params = {"first_type": first[0], "first_id": first[1], "second_type": second[0],
                          "second_id": second[1], "subtract_controls": subtract}
                response = client.get("/api/profiles/compare", params=params)
                if response.status_code == 200:
                    checks.append({"params": params, "expected": response.json()})
    write_json(OUT / "compare-check.json", checks, compress=False)

    # Image folders for the image function (one S3 listing per plate).
    settings = get_settings()
    source = CellImageSource(settings)
    folders = {plate["plate"]: source.plate_folder(plate["plate"]) for plate in plates}
    (FRONTEND / "api" / "_plates.json").write_text(json.dumps({
        "bucket_url": settings.cell_image_bucket_url,
        "prefix": settings.cell_image_prefix,
        "plates": folders,
    }, indent=1, sort_keys=True))

    meta = {
        "built": datetime.now(UTC).isoformat(timespec="seconds"),
        "datasets": health["datasets"],
        "counts": {"compounds": len(compound_ids), "genetic": len(genetic_ids), "plates": len(plates),
                   "wells": sum(p["n_wells"] for p in plates)},
        "presets": {k: v for k, v in PRESETS.items() if not k.startswith("_")},
    }
    write_json(OUT / "meta.json", meta, compress=False)

    files = [p for p in OUT.rglob("*") if p.is_file()]
    print(f"Wrote {len(files)} files, {sum(p.stat().st_size for p in files) / 1e6:.1f} MB, to {OUT} "
          f"in {time.time() - started:.0f}s")
    print("  " + ", ".join(f"{k} {v / 1e6:.2f} MB" for k, v in sizes.items()))
    if failures:
        print(f"{len(failures)} answers were not 200 (kept as errors), e.g. {failures[:3]}")
    shutil.rmtree(db_dir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
