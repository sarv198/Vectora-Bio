"""Per-perturbation phenotype summaries (for visual inspection in the UI)."""

from fastapi import APIRouter, Query, Request, Response

from app.api.deps import PrecomputedDep, SettingsDep, StoreDep
from app.schemas.common import DATA_ERROR_RESPONSES, ProfileType
from app.schemas.profile import ProfileComparison, ProfileOverview
from app.services import profile_service

router = APIRouter(responses=DATA_ERROR_RESPONSES)


@router.get(
    "/compare",
    response_model=ProfileComparison,
    summary="Agreement between two perturbations, overall and per compartment x stain channel",
)
def compare(
    request: Request,
    store: StoreDep,
    pre: PrecomputedDep,
    first_type: ProfileType,
    first_id: str,
    second_type: ProfileType,
    second_id: str,
    subtract_controls: bool = Query(default=False, description="Subtract matched control consensus first."),
) -> Response:
    params = {
        "first_type": first_type.value,
        "first_id": first_id,
        "second_type": second_type.value,
        "second_id": second_id,
        "subtract_controls": subtract_controls,
    }
    return pre.serve(
        "profile_compare",
        params,
        request,
        lambda: profile_service.compare_profiles(
            store, (first_type, first_id), (second_type, second_id), subtract_controls=subtract_controls
        ),
        cache=True,
    )


@router.get(
    "/{profile_type}/{perturbation_id}",
    response_model=ProfileOverview,
    summary="Phenotype map, strongest feature changes, response strength and image wells",
)
def overview(
    profile_type: ProfileType,
    perturbation_id: str,
    request: Request,
    store: StoreDep,
    settings: SettingsDep,
    pre: PrecomputedDep,
) -> Response:
    return pre.serve(
        "profile_overview",
        {"profile_type": profile_type.value, "perturbation_id": perturbation_id},
        request,
        lambda: profile_service.profile_overview(store, settings, profile_type, perturbation_id),
        cache=True,
    )
