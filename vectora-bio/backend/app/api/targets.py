"""Compound-to-gene matching and candidate target prioritization."""

from fastapi import APIRouter, Request, Response

from app.api.deps import DbSession, PrecomputedDep, SettingsDep, StoreDep
from app.schemas.common import ANALYSIS_ERROR_RESPONSES
from app.schemas.prediction import AnalysisResponse, TargetMatchRequest, TargetPrioritizationRequest
from app.services import analysis_service

router = APIRouter(responses=ANALYSIS_ERROR_RESPONSES)


@router.post(
    "/match", response_model=AnalysisResponse, summary="Rank genetic reagents whose profile resembles a compound"
)
def match_genes(
    body: TargetMatchRequest,
    request: Request,
    db: DbSession,
    settings: SettingsDep,
    store: StoreDep,
    pre: PrecomputedDep,
) -> Response:
    return pre.serve(
        "targets_match",
        body.model_dump(mode="json"),
        request,
        lambda: analysis_service.match_genes(body, store=store, db=db, settings=settings),
    )


@router.post("/prioritize", response_model=AnalysisResponse, summary="Rank candidate target genes for a compound")
def prioritize_targets(
    body: TargetPrioritizationRequest,
    request: Request,
    db: DbSession,
    settings: SettingsDep,
    store: StoreDep,
    pre: PrecomputedDep,
) -> Response:
    return pre.serve(
        "targets_prioritize",
        body.model_dump(mode="json"),
        request,
        lambda: analysis_service.prioritize_targets(body, store=store, db=db, settings=settings),
    )
