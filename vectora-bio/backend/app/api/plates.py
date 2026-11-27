"""Plate layouts of the imported screen (which perturbation sits in which well)."""

from fastapi import APIRouter, Request, Response

from app.api.deps import PrecomputedDep, StoreDep
from app.schemas.common import DATA_ERROR_RESPONSES
from app.schemas.profile import PlateLayout, PlateSummary
from app.services import profile_service

router = APIRouter(responses=DATA_ERROR_RESPONSES)


@router.get("", response_model=list[PlateSummary], summary="Imaged plates with modality and well counts")
def list_plates(request: Request, store: StoreDep, pre: PrecomputedDep) -> Response:
    return pre.serve("plates", {}, request, lambda: profile_service.list_plates(store), cache=True)


@router.get("/{plate}", response_model=PlateLayout, summary="Every imaged well of one plate")
def plate_layout(plate: str, request: Request, store: StoreDep, pre: PrecomputedDep) -> Response:
    return pre.serve(
        "plate_layout", {"plate": plate}, request, lambda: profile_service.plate_layout(store, plate), cache=True
    )
