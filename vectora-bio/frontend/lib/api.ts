import { setApiWaking } from "@/lib/apiStatus";
import type {
  AnalysisResponse,
  Compound,
  CompoundDetail,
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
  ProfileComparison,
  ProfileOverview,
  RescueSearchRequest,
  SimilarityRequest,
  TargetMatchRequest,
  TargetPrioritizationRequest,
} from "@/lib/types";

/**
 * Where the FastAPI backend runs. The browser never calls it directly: this site proxies /api/*
 * to it (next.config.ts), so requests stay on one origin (no CORS preflights) and the CDN in
 * front of the site can cache the API answers the backend marks cacheable.
 */
export const API_ORIGIN = (process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:8000").replace(/\/$/, "");

/** Base of every API request: this site's own /api path. */
export const API_BASE_URL = "";

/**
 * Retry schedule for requests that fail before reaching the API: dropped connections, throttling
 * (429) and gateway errors (502, 504, or a 503 that is not the API's own error) while the host
 * wakes from sleep or restarts. About 50 s in total, enough for a cold start. Exported so tests can shorten it.
 */
export const retryPolicy = { delaysMs: [1500, 3000, 6000, 10000, 14000, 16000], attemptTimeoutMs: 90000 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isApiErrorBody(body: unknown): boolean {
  return !!body && typeof body === "object" && typeof (body as Record<string, unknown>).error === "string";
}

/** An error from the API, normalized from `{error, message, details}` or FastAPI's 422 body. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }

  get missingDatasets(): string[] {
    const value = this.details.missing_datasets;
    return Array.isArray(value) ? value.map(String) : [];
  }

  get hint(): string | null {
    return typeof this.details.hint === "string" ? this.details.hint : null;
  }
}

interface ValidationIssue {
  loc?: unknown[];
  msg?: string;
}

export function parseApiError(status: number, body: unknown): ApiError {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    if (typeof record.error === "string" && typeof record.message === "string") {
      const details = record.details && typeof record.details === "object" ? record.details : {};
      return new ApiError(status, record.error, record.message, details as Record<string, unknown>);
    }
    if (Array.isArray(record.detail)) {
      const issues = (record.detail as ValidationIssue[]).map((issue) => {
        const field = (issue.loc ?? []).filter((part) => part !== "body").join(".");
        return field ? `${field}: ${issue.msg ?? "invalid"}` : (issue.msg ?? "invalid");
      });
      return new ApiError(status, "validation_error", issues.join("; ") || "Invalid request.", { issues });
    }
    if (typeof record.detail === "string") {
      return new ApiError(status, "http_error", record.detail);
    }
  }
  return new ApiError(status, "http_error", `Request failed with status ${status}.`);
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  if (init?.body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 0; ; attempt++) {
    const retriesLeft = attempt < retryPolicy.delaysMs.length;
    let response: Response | null = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), retryPolicy.attemptTimeoutMs);
    try {
      response = await fetch(`${API_BASE_URL}${path}`, { ...init, headers, signal: init?.signal ?? controller.signal });
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      response = null;
    } finally {
      clearTimeout(timer);
    }

    if (response === null) {
      if (retriesLeft) {
        setApiWaking(true);
        await sleep(retryPolicy.delaysMs[attempt]);
        continue;
      }
      setApiWaking(false);
      throw new ApiError(0, "network_error", "Cannot reach the API. It may be starting up; try again in a minute.");
    }

    const body: unknown = await response.json().catch(() => null);
    // 429 too: the host throttles requests while it starts up.
    const gateway =
      response.status === 429 ||
      response.status === 502 ||
      response.status === 504 ||
      // 500/503 without the API's own error body come from the proxy, not the API.
      ((response.status === 500 || response.status === 503) && !isApiErrorBody(body));
    if (gateway && retriesLeft) {
      setApiWaking(true);
      await sleep(retryPolicy.delaysMs[attempt]);
      continue;
    }
    setApiWaking(false);
    if (!response.ok) {
      throw parseApiError(response.status, body);
    }
    return body as T;
  }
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

const post = <T>(path: string, body: unknown) => apiFetch<T>(path, { method: "POST", body: JSON.stringify(body) });

export const api = {
  health: () => apiFetch<HealthResponse>("/api/health"),
  listCompounds: (params: Record<string, QueryValue>) => apiFetch<Page<Compound>>(`/api/compounds${buildQuery(params)}`),
  getCompound: (id: string) => apiFetch<CompoundDetail>(`/api/compounds/${encodeURIComponent(id)}`),
  listGenes: (params: Record<string, QueryValue>) =>
    apiFetch<Page<GeneticPerturbation>>(`/api/genes${buildQuery(params)}`),
  getGene: (id: string) => apiFetch<GeneDetail>(`/api/genes/${encodeURIComponent(id)}`),
  similarCompounds: (body: SimilarityRequest) => post<AnalysisResponse>("/api/similarity/compounds", body),
  matchGenes: (body: TargetMatchRequest) => post<AnalysisResponse>("/api/targets/match", body),
  prioritizeTargets: (body: TargetPrioritizationRequest) => post<AnalysisResponse>("/api/targets/prioritize", body),
  inferMoa: (body: MoaInferenceRequest) => post<AnalysisResponse>("/api/moa/infer", body),
  searchRescue: (body: RescueSearchRequest) => post<AnalysisResponse>("/api/rescue/search", body),
  listEvaluations: () => apiFetch<EvaluationListResponse>("/api/evaluation"),
  runEvaluation: (body: EvaluationRunRequest) => post<EvaluationRunResponse>("/api/evaluation/run", body),
  profileOverview: (type: "compound" | "genetic", id: string) =>
    apiFetch<ProfileOverview>(`/api/profiles/${type}/${encodeURIComponent(id)}`),
  compareProfiles: (params: {
    first_type: string;
    first_id: string;
    second_type: string;
    second_id: string;
    subtract_controls?: boolean;
  }) => apiFetch<ProfileComparison>(`/api/profiles/compare${buildQuery(params)}`),
  listPlates: () => apiFetch<PlateSummary[]>("/api/plates"),
  plateLayout: (plate: string) => apiFetch<PlateLayout>(`/api/plates/${encodeURIComponent(plate)}`),
};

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

/** URL of one rendered microscopy field (PNG), for use in <img src>. */
export function wellImageUrl({ plate, well, field, channels, size = 540, ref, grayscale }: WellImageParams): string {
  return `${API_BASE_URL}/api/images/${encodeURIComponent(plate)}/${encodeURIComponent(well)}${buildQuery({
    field,
    channels: channels.join(","),
    size,
    ref: ref ?? null,
    grayscale: grayscale ? true : null,
  })}`;
}
