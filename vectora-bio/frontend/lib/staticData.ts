import { ApiError } from "@/lib/apiError";

/**
 * Reads the precomputed data under /data (frontend/public/data, written by
 * scripts/export_static.py). Files are gzipped JSON; each is fetched once per page load.
 */

const BASE = "/data";
const cache = new Map<string, Promise<unknown>>();

/** File name for an id; must match `safe_name` in scripts/export_static.py. */
export const safeName = (identifier: string) => identifier.replace(/[^A-Za-z0-9._-]/g, "_");

async function gunzipIfNeeded(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(buffer);
  // A server may already have decoded the file (Content-Encoding); only gunzip real gzip data.
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return buffer;
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

async function fetchWithRetry(url: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url);
      if (response.status >= 500 && attempt < 2) throw new Error(`HTTP ${response.status}`);
      return response;
    } catch (error) {
      if (attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
}

async function load(path: string): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await fetchWithRetry(`${BASE}/${path}`);
  } catch {
    throw new ApiError(0, "network_error", "Could not load the data. Check your connection and try again.");
  }
  if (response.status === 404) throw new ApiError(404, "not_found", "Not found in this dataset.");
  if (!response.ok) throw new ApiError(response.status, "http_error", `Could not load ${path} (${response.status}).`);
  return gunzipIfNeeded(await response.arrayBuffer());
}

/** Gzipped (or plain) JSON file under /data, cached for the page's lifetime. */
export function readJson<T>(path: string): Promise<T> {
  let entry = cache.get(path);
  if (!entry) {
    entry = load(path).then((buffer) => JSON.parse(new TextDecoder().decode(buffer)) as T);
    entry.catch(() => cache.delete(path)); // let a failed load be retried
    cache.set(path, entry);
  }
  return entry as Promise<T>;
}

/** Raw binary file under /data (the consensus profile matrix). */
export function readBinary(path: string): Promise<ArrayBuffer> {
  let entry = cache.get(path) as Promise<ArrayBuffer> | undefined;
  if (!entry) {
    entry = load(path);
    entry.catch(() => cache.delete(path));
    cache.set(path, entry);
  }
  return entry;
}

/** For tests: forget everything loaded. */
export function clearDataCache(): void {
  cache.clear();
}
