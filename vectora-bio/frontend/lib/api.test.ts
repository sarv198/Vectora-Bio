import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, api, buildQuery, parseApiError, wellImageUrl } from "@/lib/api";
import { formatSigned, optionalNumber, splitLabels, topPercent } from "@/lib/format";
import { createLimiter } from "@/lib/limiter";
import { PRESETS, variantKey } from "@/lib/presets";
import { clearDataCache, safeName } from "@/lib/staticData";
import type { ProfileComparison } from "@/lib/types";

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

describe("buildQuery and image URLs", () => {
  it("drops empty values", () => {
    expect(buildQuery({ search: "abc", cell_line: "", timepoint: null, limit: 25 })).toBe("?search=abc&limit=25");
    expect(buildQuery({})).toBe("");
  });

  it("points images at the image function", () => {
    expect(wellImageUrl({ plate: "P1", well: "A01", field: 5, channels: ["DNA", "ER"] })).toBe(
      "/api/images?plate=P1&well=A01&field=5&channels=DNA%2CER&size=540",
    );
  });
});

describe("presets", () => {
  it("builds the same keys as the export script", () => {
    expect(variantKey({ top_k: 5, perturbation_types: null, neighbor_weight: 2 })).toBe(
      "neighbor_weight=2|perturbation_types=all|top_k=5",
    );
    expect(variantKey({ annotated_only: true, top_k: 10 })).toBe("annotated_only=1|top_k=10");
    expect(variantKey({ perturbation_types: ["crispr"], top_k: 5 })).toBe("perturbation_types=crispr|top_k=5");
    expect(safeName("BRD-K68164687-001-01-6")).toBe("BRD-K68164687-001-01-6");
    expect(safeName("a/b c")).toBe("a_b_c");
  });
});

// ---------------------------------------------------------------------------------------
// The exported data itself (frontend/public/data, written by scripts/export_static.py).
// ---------------------------------------------------------------------------------------

const DATA = path.resolve(__dirname, "../public/data");
const haveData = existsSync(path.join(DATA, "meta.json"));

function serveDataFromDisk() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const file = path.join(DATA, decodeURIComponent(url.replace(/^\/data\//, "")));
      if (!existsSync(file)) return new Response("not found", { status: 404 });
      return new Response(readFileSync(file));
    }),
  );
}

const combos = (spec: Record<string, unknown[]>) =>
  Object.entries(spec).reduce<Record<string, unknown>[]>(
    (acc, [key, values]) => acc.flatMap((partial) => values.map((value) => ({ ...partial, [key]: value }))),
    [{}],
  );

describe.skipIf(!haveData)("static data", () => {
  beforeEach(() => {
    clearDataCache();
    serveDataFromDisk();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reports the dataset", async () => {
    const health = await api.health();
    expect(health.database.compound_count).toBe(306);
    expect(health.database.genetic_perturbation_count).toBe(465);
    expect(health.features?.evaluation_runs).toBe(false);
  });

  it("searches compounds and genes like the API did", async () => {
    const all = await api.listCompounds({ limit: 500 });
    expect(all.total).toBe(306);
    const found = await api.listCompounds({ search: "epothilone", limit: 5 });
    expect(found.items.map((c) => c.compound_name)).toContain("epothilone-b");
    const unannotated = await api.listCompounds({ annotated: false, limit: 500 });
    expect(unannotated.items.every((c) => !c.moa)).toBe(true);
    const genes = await api.listGenes({ search: "tubb", limit: 20 });
    expect(genes.items.length).toBeGreaterThan(0);
  });

  it("has every preset the Parameters panels offer", async () => {
    const compound = (await api.listCompounds({ limit: 1 })).items[0].compound_id;
    const bundle = JSON.parse(
      new TextDecoder().decode(
        await new Response(
          new Blob([readFileSync(path.join(DATA, "compounds", `${safeName(compound)}.json.gz`))])
            .stream()
            .pipeThrough(new DecompressionStream("gzip")),
        ).arrayBuffer(),
      ),
    );
    for (const params of combos(PRESETS.similarity)) {
      expect(bundle.analyses.similarity).toHaveProperty([variantKey(params)]);
    }
    for (const params of combos(PRESETS.targets)) {
      expect(bundle.analyses.targets_prioritize).toHaveProperty([variantKey(params)]);
    }
    for (const params of combos(PRESETS.moa)) {
      expect(bundle.analyses.moa).toHaveProperty([variantKey(params)]);
    }
  });

  it("answers analyses at the presets and refuses other combinations", async () => {
    const id = "BRD-K68164687-001-01-6";
    const defaults = await api.similarCompounds({ compound_id: id });
    expect(defaults.predictions).toHaveLength(5);
    const ten = await api.similarCompounds({ compound_id: id, top_k: 10 });
    expect(ten.predictions).toHaveLength(10);
    const targets = await api.prioritizeTargets({ compound_id: id, top_k: 5, neighbor_weight: 2, n_neighbors: 10 });
    expect(targets.predictions[0].candidate_name).toBe("TUBB");
    await expect(api.similarCompounds({ compound_id: id, top_k: 6 })).rejects.toMatchObject({ code: "not_precomputed" });
    await expect(api.similarCompounds({ compound_id: "NOPE" })).rejects.toBeInstanceOf(ApiError);
  });

  it("compares profiles in the browser exactly like the API", async () => {
    const checks = JSON.parse(readFileSync(path.join(DATA, "compare-check.json"), "utf8")) as {
      params: Parameters<typeof api.compareProfiles>[0];
      expected: ProfileComparison;
    }[];
    expect(checks.length).toBeGreaterThan(5);
    for (const { params, expected } of checks) {
      const actual = await api.compareProfiles(params);
      expect(actual.cosine).toBeCloseTo(expected.cosine, 5);
      const byCell = new Map(actual.cells.map((c) => [`${c.compartment}/${c.channel}`, c]));
      expect(byCell.size).toBe(expected.cells.length);
      for (const cell of expected.cells) {
        const mine = byCell.get(`${cell.compartment}/${cell.channel}`);
        expect(mine?.n_features).toBe(cell.n_features);
        expect(mine?.cosine).toBeCloseTo(cell.cosine, 5);
      }
    }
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
