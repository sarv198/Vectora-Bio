import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, api, buildQuery, parseApiError, retryPolicy } from "@/lib/api";
import { isApiWaking } from "@/lib/apiStatus";
import { createLimiter } from "@/lib/limiter";
import { formatSigned, optionalNumber, splitLabels, topPercent } from "@/lib/format";

describe("parseApiError", () => {
  it("reads the backend error envelope", () => {
    const error = parseApiError(503, {
      error: "data_not_loaded",
      message: "Required data has not been loaded: compound_profiles.",
      details: { missing_datasets: ["compound_profiles"], hint: "Run the import." },
    });
    expect(error.code).toBe("data_not_loaded");
    expect(error.missingDatasets).toEqual(["compound_profiles"]);
    expect(error.hint).toBe("Run the import.");
  });

  it("flattens FastAPI validation errors", () => {
    const error = parseApiError(422, {
      detail: [{ loc: ["body", "compound_id"], msg: "String should have at least 1 character" }],
    });
    expect(error.code).toBe("validation_error");
    expect(error.message).toBe("compound_id: String should have at least 1 character");
  });

  it("falls back for unknown bodies", () => {
    expect(parseApiError(500, null).message).toContain("500");
  });
});

describe("buildQuery", () => {
  it("drops empty values", () => {
    expect(buildQuery({ search: "abc", cell_line: "", timepoint: null, limit: 25 })).toBe("?search=abc&limit=25");
    expect(buildQuery({})).toBe("");
  });
});

describe("api client", () => {
  const defaults = [...retryPolicy.delaysMs];
  afterEach(() => {
    vi.unstubAllGlobals();
    retryPolicy.delaysMs = [...defaults];
  });

  it("retries gateway errors while the host wakes, then succeeds", async () => {
    retryPolicy.delaysMs = [0, 0, 0, 0];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }))
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("Too Many Requests", { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "ok" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.health()).resolves.toMatchObject({ status: "ok" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(isApiWaking()).toBe(false);
  });

  it("does not retry the API's own errors", async () => {
    retryPolicy.delaysMs = [0, 0, 0];
    const body = { error: "data_not_loaded", message: "Load the data.", details: {} };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.health()).rejects.toMatchObject({ status: 503, code: "data_not_loaded" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends GET requests without a JSON content type (no CORS preflight)", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.listPlates();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plates");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
  });

  it("throws ApiError with the parsed body on non-2xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "not_found", message: "nope", details: {} }), { status: 404 })),
    );
    await expect(api.getCompound("X")).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("reports network failures once retries run out", async () => {
    retryPolicy.delaysMs = [0];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const error = await api.health().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("network_error");
  });

  it("posts JSON bodies", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ predictions: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.similarCompounds({ compound_id: "C1", top_k: 5 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/api\/similarity\/compounds$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ compound_id: "C1", top_k: 5 });
  });
});

describe("format helpers", () => {
  it("formats and parses", () => {
    expect(formatSigned(0.5)).toBe("+0.500");
    expect(formatSigned(-0.25, 2)).toBe("-0.25");
    expect(optionalNumber(" 48 ")).toBe(48);
    expect(optionalNumber("")).toBeNull();
    expect(optionalNumber("abc")).toBeNull();
  });
});

describe("annotation helpers", () => {
  it("splits pipe-separated labels", () => {
    expect(splitLabels("kinase inhibitor| CDK inhibitor |kinase inhibitor")).toEqual([
      "kinase inhibitor",
      "CDK inhibitor",
    ]);
    expect(splitLabels(null)).toEqual([]);
  });

  it("formats percentiles as top-x", () => {
    expect(topPercent(98.8)).toBe("Top 1.2%");
    expect(topPercent(50)).toBe("Top 50%");
    expect(topPercent(100)).toBe("Top 0.1%");
    expect(topPercent(null)).toBe("n/a");
  });
});

describe("limiter", () => {
  it("runs at most N tasks at once, in order, and releases safely", () => {
    const acquire = createLimiter(2);
    const started: number[] = [];
    const releases = [1, 2, 3, 4].map((n) => acquire(() => started.push(n)));
    expect(started).toEqual([1, 2]);
    releases[0]();
    releases[0](); // releasing twice is harmless
    expect(started).toEqual([1, 2, 3]);
    releases[3](); // leaves the queue before starting
    releases[1]();
    expect(started).toEqual([1, 2, 3]);
    releases[2]();
  });
});
