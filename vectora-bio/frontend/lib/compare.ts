import { ApiError } from "@/lib/apiError";
import { readBinary, readJson } from "@/lib/staticData";
import type { MapAgreement, ProfileComparison } from "@/lib/types";

/**
 * Compares two perturbations in the browser, as the API's compare_profiles did: the overall
 * cosine between their consensus profiles and the cosine within each compartment x stain cell of
 * the phenotype map. With `subtractControls`, each profile first has its matched negative-control
 * consensus subtracted (the rescue view). Profiles come from /data/profiles.bin (float32).
 */

interface ProfileIndex {
  n_features: number;
  profiles: { type: "compound" | "genetic"; id: string; control: number }[];
  n_controls: number;
  cells: { compartment: string; channel: string; features: number[] }[];
}

let loaded: Promise<{ index: ProfileIndex; matrix: Float32Array; rows: Map<string, number> }> | null = null;

function profiles() {
  if (!loaded) {
    loaded = Promise.all([readJson<ProfileIndex>("profiles.json"), readBinary("profiles.bin")]).then(
      ([index, buffer]) => {
        const rows = new Map(index.profiles.map((p, i) => [`${p.type}:${p.id}`, i]));
        return { index, matrix: new Float32Array(buffer), rows };
      },
    );
    loaded.catch(() => {
      loaded = null;
    });
  }
  return loaded;
}

function cosine(a: Float64Array, b: Float64Array, features?: number[]): number | null {
  let dot = 0;
  let na = 0;
  let nb = 0;
  if (features) {
    for (const i of features) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
  } else {
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
  }
  const denominator = Math.sqrt(na) * Math.sqrt(nb);
  return denominator && Number.isFinite(denominator) ? dot / denominator : null;
}

export async function compareProfiles(params: {
  first_type: string;
  first_id: string;
  second_type: string;
  second_id: string;
  subtract_controls?: boolean;
}): Promise<ProfileComparison> {
  const { index, matrix, rows } = await profiles();
  const n = index.n_features;
  const subtract = Boolean(params.subtract_controls);

  const vector = (type: string, id: string): Float64Array => {
    const row = rows.get(`${type}:${id}`);
    if (row === undefined) throw new ApiError(404, "not_found", `No ${type} profile for ${id}.`);
    const out = Float64Array.from(matrix.subarray(row * n, (row + 1) * n));
    if (subtract) {
      const control = index.profiles.length + index.profiles[row].control;
      const values = matrix.subarray(control * n, (control + 1) * n);
      for (let i = 0; i < n; i++) out[i] -= values[i];
    }
    return out;
  };

  const a = vector(params.first_type, params.first_id);
  const b = vector(params.second_type, params.second_id);
  const cells: MapAgreement[] = [];
  for (const cell of index.cells) {
    const value = cosine(a, b, cell.features);
    if (value !== null) {
      cells.push({ compartment: cell.compartment, channel: cell.channel, n_features: cell.features.length, cosine: value });
    }
  }
  return {
    first_id: params.first_id,
    second_id: params.second_id,
    cosine: cosine(a, b) ?? 0,
    subtract_controls: subtract,
    cells,
  };
}
