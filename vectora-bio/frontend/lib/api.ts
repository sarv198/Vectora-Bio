import { ApiError, parseApiError } from "@/lib/apiError";
import { compareProfiles } from "@/lib/compare";
import { PRESETS, variantKey } from "@/lib/presets";
import { readJson, safeName } from "@/lib/staticData";
import type {
  AnalysisResponse,
  Compound,
  CompoundDetail,
  DatasetStatus,
  EvaluationListResponse,
  EvaluationRunRequest,
  EvaluationRunResponse,
  GeneDetail,
  GeneticPerturbation,
  HealthResponse,
  MoaInferenceRequest,
  Page,
  PlateLayout,
  PlateSummary,
  ProfileOverview,
  RescueSearchRequest,
  SimilarityRequest,
  TargetMatchRequest,
  TargetPrioritizationRequest,
} from "@/lib/types";

export { ApiError, parseApiError };

/**
 * The site's data. Everything is precomputed by scripts/export_static.py and served as static
 * files from /data, so there is no API server: analyses at the preset parameters
 * (lib/presets.json), profile overviews, plate layouts, search and benchmarks are read from
 * files, comparisons are computed in the browser (lib/compare.ts), and cell images are rendered
 * on demand by the image function (api/images.py). The function names and return types are
 * those of the former REST API, so pages did not change.
 */

interface Meta {
  built: string;
  datasets: DatasetStatus[];
  counts: { compounds: number; genetic: number; plates: number; wells: number };
}

type Stored<T> = T | { error_status: number };

interface CompoundBundle {
  detail?: Stored<CompoundDetail>;
  overview?: Stored<ProfileOverview>;
  analyses: Record<string, Record<string, Stored<AnalysisResponse>>>;
}

interface GeneBundle {
  overview?: Stored<ProfileOverview>;
  analyses: Record<string, Record<string, Stored<AnalysisResponse>>>;
}

const NOT_AVAILABLE: Record<number, string> = {
  404: "Not found in this dataset.",
  422: "This query cannot be analysed (for example, its profile is missing).",
  503: "This analysis needs data that is not part of this dataset.",
};

function unwrap<T>(value: Stored<T> | undefined, what: string): T {
  if (value === undefined) throw new ApiError(404, "not_found", `${what} is not available.`);
  if (value && typeof value === "object" && "error_status" in value) {
    const status = (value as { error_status: number }).error_status;
    throw new ApiError(status, "not_available", NOT_AVAILABLE[status] ?? `${what} is not available.`);
  }
  return value as T;
}

const compoundBundle = (id: string) => readJson<CompoundBundle>(`compounds/${safeName(id)}.json.gz`);
const geneBundle = (id: string) => readJson<GeneBundle>(`genes/${safeName(id)}.json.gz`);

async function analysis(
  bundle: Promise<CompoundBundle | GeneBundle>,
  kind: string,
  params: Record<string, unknown>,
): Promise<AnalysisResponse> {
  let loaded: CompoundBundle | GeneBundle;
  try {
    loaded = await bundle;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new ApiError(404, "not_found", "No profile for this query in the dataset.");
    }
    throw error;
  }
  const variants = loaded.analyses[kind];
  const key = variantKey(params);
  if (!variants || !(key in variants)) {
    throw new ApiError(400, "not_precomputed", "This combination of parameters is not available on this site.", { key });
  }
  return unwrap(variants[key], "This analysis");
}

const contains = (value: unknown, needle: string) => String(value ?? "").toLowerCase().includes(needle);

function paginate<T>(items: T[], limit = 50, offset = 0): Page<T> {
  return { items: items.slice(offset, offset + limit), total: items.length, limit, offset };
}

export const api = {
  health: async (): Promise<HealthResponse> => {
    const meta = await readJson<Meta>("meta.json");
    return {
      status: "ok",
      app_name: "vectora-bio",
      version: meta.built,
      environment: "static",
      database: {
        status: "ok",
        dialect: "static data",
        message: null,
        compound_count: meta.counts.compounds,
        genetic_perturbation_count: meta.counts.genetic,
      },
      datasets: meta.datasets,
      features: { evaluation_runs: false },
    };
  },

  listCompounds: async (params: {
    search?: string | null;
    moa?: string | null;
    annotated?: boolean | null;
    limit?: number;
    offset?: number;
  }): Promise<Page<Compound>> => {
    let items = await readJson<Compound[]>("compounds.json.gz");
    const search = params.search?.trim().toLowerCase();
    if (search) items = items.filter((c) => contains(c.compound_id, search) || contains(c.compound_name, search));
    const moa = params.moa?.trim().toLowerCase();
    if (moa) items = items.filter((c) => contains(c.moa, moa));
    if (params.annotated !== undefined && params.annotated !== null) {
      items = items.filter((c) => Boolean(c.moa && String(c.moa).trim()) === params.annotated);
    }
    return paginate(items, params.limit, params.offset);
  },

  getCompound: async (id: string): Promise<CompoundDetail> =>
    unwrap((await compoundBundle(id).catch(notFound("Compound"))).detail, "This compound"),

  listGenes: async (params: {
    search?: string | null;
    perturbation_type?: string | null;
    limit?: number;
    offset?: number;
  }): Promise<Page<GeneticPerturbation>> => {
    let items = await readJson<GeneticPerturbation[]>("genes.json.gz");
    const search = params.search?.trim().toLowerCase();
    if (search) {
      items = items.filter(
        (g) => contains(g.gene_symbol, search) || contains(g.gene_id, search) || contains(g.perturbation_id, search),
      );
    }
    if (params.perturbation_type) items = items.filter((g) => g.perturbation_type === params.perturbation_type);
    return paginate(items, params.limit, params.offset);
  },

  getGene: async (id: string): Promise<GeneDetail> => {
    const genes = await readJson<{ by_id: Record<string, GeneDetail>; by_symbol: Record<string, string> }>(
      "gene-details.json.gz",
    );
    const found = genes.by_id[id] ?? genes.by_id[genes.by_symbol[id.trim().toLowerCase()] ?? ""];
    if (!found) throw new ApiError(404, "not_found", `No gene ${id} in this dataset.`);
    return found;
  },

  similarCompounds: (body: SimilarityRequest) =>
    analysis(compoundBundle(body.compound_id), "similarity", {
      top_k: body.top_k ?? PRESETS.similarity.top_k[0],
      annotated_only: body.annotated_only ?? false,
    }),

  matchGenes: (body: TargetMatchRequest) =>
    analysis(compoundBundle(body.compound_id), "targets_match", {
      top_k: body.top_k ?? PRESETS.targets.top_k[0],
      perturbation_types: body.perturbation_types ?? null,
    }),

  prioritizeTargets: (body: TargetPrioritizationRequest) =>
    analysis(compoundBundle(body.compound_id), "targets_prioritize", {
      top_k: body.top_k ?? PRESETS.targets.top_k[0],
      perturbation_types: body.perturbation_types ?? null,
      neighbor_weight: body.neighbor_weight ?? PRESETS.targets.neighbor_weight[0],
    }),

  inferMoa: (body: MoaInferenceRequest) =>
    analysis(compoundBundle(body.compound_id), "moa", { top_k: body.top_k ?? PRESETS.moa.top_k[0] }),

  searchRescue: (body: RescueSearchRequest) =>
    analysis(geneBundle(body.perturbation_id ?? ""), "rescue", {
      top_k: body.top_k ?? PRESETS.rescue.top_k[0],
      exclude_stress_like: body.exclude_stress_like ?? false,
    }),

  listEvaluations: () => readJson<EvaluationListResponse>("evaluation.json.gz"),

  runEvaluation: async (_body: EvaluationRunRequest): Promise<EvaluationRunResponse> => {
    throw new ApiError(403, "feature_disabled", "Running benchmarks is not available on the public site.");
  },

  profileOverview: async (type: "compound" | "genetic", id: string): Promise<ProfileOverview> => {
    const bundle = await (type === "compound" ? compoundBundle(id) : geneBundle(id)).catch(notFound("Profile"));
    return unwrap(bundle.overview, "This profile");
  },

  compareProfiles,

  listPlates: () => readJson<PlateSummary[]>("plates.json.gz"),

  plateLayout: (plate: string) =>
    readJson<PlateLayout>(`plates/${safeName(plate)}.json.gz`).catch((error: unknown) => {
      throw error instanceof ApiError && error.status === 404
        ? new ApiError(404, "not_found", `Plate ${plate} is not part of this dataset.`)
        : error;
    }),
};

function notFound(what: string) {
  return (error: unknown): never => {
    if (error instanceof ApiError && error.status === 404) {
      throw new ApiError(404, "not_found", `${what} not found in this dataset.`);
    }
    throw error;
  };
}

type QueryValue = string | number | boolean | null | undefined;

export function buildQuery(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      search.set(key, String(value));
    }
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

export interface WellImageParams {
  plate: string;
  well: string;
  field: number;
  channels: string[];
  size?: number;
  /** Same-plate well whose intensities set the display range (normally a control well). */
  ref?: string | null;
  grayscale?: boolean;
}

/** URL of one rendered microscopy field (PNG) from the image function, for use in <img src>. */
export function wellImageUrl({ plate, well, field, channels, size = 540, ref, grayscale }: WellImageParams): string {
  return `/api/images${buildQuery({
    plate,
    well,
    field,
    channels: channels.join(","),
    size,
    ref: ref ?? null,
    grayscale: grayscale ? true : null,
  })}`;
}
