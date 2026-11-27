"use client";

import { useEffect, useState } from "react";

import { Dots } from "@/components/ui";
import { useApiWaking } from "@/lib/apiStatus";

/**
 * Shown while requests are being retried because the API is waking up or restarting, so a slow
 * first request reads as "starting" rather than as an error. Appears only after a short delay so
 * a single quick retry does not flash it.
 */
export function ApiWakeNotice() {
  const waking = useApiWaking();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!waking) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), 1500);
    return () => window.clearTimeout(timer);
  }, [waking]);

  if (!visible) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="mb-8 flex flex-wrap items-center gap-x-3 gap-y-1 border-y border-warn-line bg-warn-soft px-4 py-2.5 font-mono text-[11px] tracking-[0.06em] text-warn uppercase"
    >
      <span className="relative flex h-1.5 w-1.5" aria-hidden>
        <span className="absolute inset-0 animate-ping rounded-full bg-warn opacity-60 motion-reduce:hidden" />
        <span className="relative h-1.5 w-1.5 rounded-full bg-warn" />
      </span>
      Waking the analysis server
      <Dots />
      <span className="text-ink-2 normal-case">
        It sleeps when idle and takes about a minute to start. Your request will continue on its own.
      </span>
    </div>
  );
}
