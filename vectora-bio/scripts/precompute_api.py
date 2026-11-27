"""Precompute the site's default answers so the deployed API can serve them from files.

Runs every request the website makes with default settings (each analysis for every compound
and gene, every profile page, the comparison each result page opens first, and the plate
layouts) through the API in-process, on this machine's full CPU, and records the successful
answers as gzipped JSON. See backend/app/services/precomputed.py for how they are served.

Usage, from vectora-bio/ (no database server needed):
    backend\\.venv\\Scripts\\python.exe scripts/precompute_api.py [--workers N] [--use-database]

By default the compound and gene metadata are loaded from data/processed/metadata/*.parquet into
a throwaway SQLite database: the same files the production database was loaded from.
--use-database uses DATABASE_URL from .env instead.

Writes data/precomputed/ (gitignored). scripts/stage_api.py copies it into the API image.
Re-run it whenever data/processed or the analysis code changes.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import shutil
import sys
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import UTC, datetime
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
OUT = PROJECT / "data" / "precomputed"

# The same answers the public image would compute (see deploy/api/Dockerfile).
ENV = {
    "PERSIST_ANALYSIS_RUNS": "false",
    "EVALUATION_RUNS_ENABLED": "false",
    "PRECOMPUTE_RECORD_DIR": str(OUT),
}

# Request bodies exactly as the website sends them with default settings (frontend/app/*/page.tsx).
def similarity(c: str) -> dict:
    return {"compound_id": c, "cell_line": None, "timepoint": None, "top_k": 5, "annotated_only": False,
            "min_replicate_cosine": None}


def targets_match(c: str) -> dict:
    return {"compound_id": c, "cell_line": None, "timepoint": None, "genetic_timepoint": None,
            "perturbation_types": None, "use_absolute_similarity": True, "top_k": 5}


def targets_prioritize(c: str) -> dict:
    return {**targets_match(c), "neighbor_weight": 2, "n_neighbors": 10}


def moa(c: str) -> dict:
    return {"compound_id": c, "cell_line": None, "timepoint": None, "n_neighbors": 10, "top_k": 5}


def rescue(g: str) -> dict:
    return {"perturbation_id": g, "cell_line": None, "timepoint": None, "subtract_matched_controls": True,
            "exclude_weak_responses": True, "min_response_percentile": 0.95, "exclude_stress_like": False, "top_k": 5}


_client = None


def _metadata_database() -> None:
    """Load the processed metadata files into a throwaway SQLite database for every worker."""
    db_dir = Path(tempfile.mkdtemp(prefix="vb-precompute-"))
    ENV["DATABASE_URL"] = f"sqlite:///{(db_dir / 'metadata.db').as_posix()}"
    os.environ.update(ENV)
    sys.path.insert(0, str(PROJECT / "backend"))
    os.chdir(PROJECT / "backend")
    logging.disable(logging.WARNING)
    from app.db.session import init_db
    from app.pipeline.import_metadata import import_metadata

    init_db()
    metadata = PROJECT / "data" / "processed" / "metadata"
    for kind, name in (("compounds", "compound_metadata.parquet"), ("genetic", "genetic_metadata.parquet")):
        summary = import_metadata(str(metadata / name), kind)
        print(f"Loaded {summary.get('n_upserted', '?')} {kind} metadata rows into a temporary database")


def _init_worker() -> None:
    global _client
    os.environ.update(ENV)
    sys.path.insert(0, str(PROJECT / "backend"))
    os.chdir(PROJECT / "backend")
    logging.disable(logging.WARNING)
    from fastapi.testclient import TestClient

    from app.main import create_app

    _client = TestClient(create_app())
    _client.__enter__()


def _run(task: tuple) -> tuple:
    """(kind, label, method, path, payload) -> (kind, label, status, json-or-None)."""
    kind, label, method, path, payload = task
    if method == "POST":
        response = _client.post(path, json=payload)
    else:
        response = _client.get(path, params=payload)
    keep = kind in {"similarity", "targets_prioritize", "moa", "rescue", "list"}
    body = response.json() if response.status_code == 200 and keep else None
    return kind, label, response.status_code, body


def _pool(workers: int, tasks: list[tuple], phase: str) -> list[tuple]:
    results, started = [], time.time()
    with ProcessPoolExecutor(workers, initializer=_init_worker) as pool:
        futures = [pool.submit(_run, task) for task in tasks]
        for i, future in enumerate(as_completed(futures), 1):
            results.append(future.result())
            if i % 250 == 0 or i == len(futures):
                print(f"  {phase}: {i}/{len(futures)} ({time.time() - started:.0f}s)", flush=True)
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--workers", type=int, default=max(1, min(8, (os.cpu_count() or 2) - 1)))
    parser.add_argument("--use-database", action="store_true", help="Use DATABASE_URL from .env for metadata.")
    args = parser.parse_args()

    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    t0 = time.time()
    if not args.use_database:
        _metadata_database()

    # Identifiers come from the API itself (database metadata).
    lists = _pool(1, [("list", "compounds", "GET", "/api/compounds", {"limit": 500}),
                      ("list", "genes", "GET", "/api/genes", {"limit": 500}),
                      ("list", "plates", "GET", "/api/plates", None)], "lists")
    found = {label: body for _, label, status, body in lists if status == 200}
    if "compounds" not in found or "genes" not in found:
        print("Could not list compounds and genes. Is the local database running (docker compose up -d db)?")
        return 1
    compounds = sorted({c["compound_id"] for c in found["compounds"]["items"]})
    genes = sorted({g["perturbation_id"] for g in found["genes"]["items"]})
    plates = [p["plate"] for p in found.get("plates") or []]
    print(f"{len(compounds)} compounds, {len(genes)} genetic reagents, {len(plates)} plates; {args.workers} workers")

    tasks = []
    for c in compounds:
        tasks += [
            ("similarity", c, "POST", "/api/similarity/compounds", similarity(c)),
            ("targets_prioritize", c, "POST", "/api/targets/prioritize", targets_prioritize(c)),
            ("targets_match", c, "POST", "/api/targets/match", targets_match(c)),
            ("moa", c, "POST", "/api/moa/infer", moa(c)),
            ("profile_overview", c, "GET", f"/api/profiles/compound/{c}", None),
        ]
    for g in genes:
        tasks += [
            ("rescue", g, "POST", "/api/rescue/search", rescue(g)),
            ("profile_overview", g, "GET", f"/api/profiles/genetic/{g}", None),
        ]
    tasks += [("plate_layout", p, "GET", f"/api/plates/{p}", None) for p in plates]
    results = _pool(args.workers, tasks, "analyses and profiles")

    # The comparison each result page opens first (its default selected row).
    pairs = set()
    for kind, label, status, body in results:
        if status != 200 or not body:
            continue
        predictions = body.get("predictions") or []
        if kind == "similarity" and predictions:
            pairs.add(("compound", label, "compound", predictions[0]["candidate_id"], False))
        elif kind == "targets_prioritize" and predictions:
            reagents = predictions[0].get("candidate_annotations", {}).get("reagents") or []
            if reagents:
                pairs.add(("compound", label, "genetic", reagents[0]["perturbation_id"], False))
        elif kind == "moa":
            neighbors = (body.get("details") or {}).get("neighbors") or []
            if neighbors:
                pairs.add(("compound", label, "compound", neighbors[0]["compound_id"], False))
        elif kind == "rescue" and predictions:
            if str((body.get("query_annotations") or {}).get("perturbation_type")) in {"crispr", "orf", "sirna"}:
                pairs.add(("genetic", label, "compound", predictions[0]["candidate_id"], True))
    compare_tasks = [
        ("profile_compare", f"{a}:{b}", "GET", "/api/profiles/compare",
         {"first_type": ft, "first_id": a, "second_type": st, "second_id": b, "subtract_controls": sub})
        for ft, a, st, b, sub in sorted(pairs)
    ]
    results += _pool(args.workers, compare_tasks, "comparisons")

    sys.path.insert(0, str(PROJECT / "backend"))
    os.chdir(PROJECT / "backend")
    from app.config import get_settings
    from app.services.precomputed import MANIFEST, data_fingerprint

    files = list(OUT.rglob("*.json.gz"))
    failed = [(kind, label, status) for kind, label, status, _ in results if status != 200]
    manifest = {
        "created": datetime.now(UTC).isoformat(timespec="seconds"),
        "entries": len(files),
        "bytes": sum(f.stat().st_size for f in files),
        "data": data_fingerprint(get_settings().processed_dir),
        "skipped_non_200": len(failed),
    }
    (OUT / MANIFEST).write_text(json.dumps(manifest, indent=1))
    print(f"Wrote {len(files)} answers ({manifest['bytes'] / 1e6:.1f} MB gzipped) to {OUT} in {time.time() - t0:.0f}s")
    if failed:
        print(f"{len(failed)} requests did not return 200 and are computed live instead, e.g. {failed[:3]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
