/**
 * At most `max` tasks hold a slot at once; the rest wait in order. `acquire(onGrant)` queues a
 * task and returns a function that releases its slot (or leaves the queue if not yet started).
 * Calling the returned function more than once is harmless.
 */
export function createLimiter(max: number) {
  let active = 0;
  const queue = new Set<() => void>();

  const pump = () => {
    for (const start of queue) {
      if (active >= max) break;
      queue.delete(start);
      active += 1;
      start();
    }
  };

  return function acquire(onGrant: () => void): () => void {
    let state: "queued" | "active" | "done" = "queued";
    const start = () => {
      state = "active";
      onGrant();
    };
    queue.add(start);
    pump();
    return () => {
      if (state === "queued") queue.delete(start);
      if (state === "active") {
        active -= 1;
        pump();
      }
      state = "done";
    };
  };
}

/**
 * Cell images load four at a time. A comparison page asks for 8-12 fields at once; on the slow
 * free host that burst queued behind itself until requests timed out.
 */
export const acquireImageSlot = createLimiter(4);
