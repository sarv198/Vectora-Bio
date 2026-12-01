import presets from "@/lib/presets.json";

import type { GeneticPerturbationType } from "@/lib/types";

/**
 * The parameter combinations the site precomputes (scripts/export_static.py reads the same file).
 * The first value of each list is the default.
 */
export const PRESETS = presets as unknown as {
  similarity: { top_k: number[]; annotated_only: boolean[] };
  targets: { top_k: number[]; perturbation_types: (GeneticPerturbationType[] | null)[]; neighbor_weight: number[] };
  moa: { top_k: number[] };
  rescue: { top_k: number[]; exclude_stress_like: boolean[] };
};

/** Key of one preset combination; must match `variant_key` in scripts/export_static.py. */
export function variantKey(params: Record<string, unknown>): string {
  return Object.keys(params)
    .sort()
    .map((key) => {
      const value = params[key];
      let text: string;
      if (value === null || value === undefined) text = "all";
      else if (typeof value === "boolean") text = value ? "1" : "0";
      else if (Array.isArray(value)) text = value.map(String).join("+");
      else text = String(value);
      return `${key}=${text}`;
    })
    .join("|");
}
