"use client";

import { useSyncExternalStore } from "react";

/**
 * Whether the API is currently waking up (a request is being retried after a gateway error or a
 * dropped connection). The free host sleeps when idle and takes about a minute to start; the UI
 * shows a notice instead of an error while requests retry.
 */
let waking = false;
const listeners = new Set<() => void>();

export function setApiWaking(value: boolean): void {
  if (waking === value) return;
  waking = value;
  for (const listener of listeners) listener();
}

export function isApiWaking(): boolean {
  return waking;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useApiWaking(): boolean {
  return useSyncExternalStore(subscribe, isApiWaking, () => false);
}
