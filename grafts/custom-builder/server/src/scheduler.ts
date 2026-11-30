export interface GraphNode {
  id: number;
  deps: number[];
}

export async function runGraph<T>(
  nodes: GraphNode[],
  run: (id: number, signal: AbortSignal) => Promise<T>,
  options: { concurrency: number; signal: AbortSignal }
): Promise<Map<number, T>> {
  const known = new Set(nodes.map((n) => n.id));
  for (const node of nodes) {
    for (const dep of node.deps) {
      if (!known.has(dep)) throw new Error(`stage ${node.id} depends on unknown stage ${dep}`);
    }
  }

  const results = new Map<number, T>();
  const started = new Set<number>();
  const running = new Map<number, Promise<void>>();
  const inner = new AbortController();
  const onAbort = () => inner.abort();
  if (options.signal.aborted) inner.abort();
  else options.signal.addEventListener('abort', onAbort, { once: true });
  const limit = Math.max(1, Math.floor(options.concurrency) || 1);
  let failure: { error: unknown } | null = null;

  const ready = () =>
    nodes.filter((n) => !started.has(n.id) && n.deps.every((d) => results.has(d)));

  try {
    while (results.size < nodes.length) {
      if (!failure && !inner.signal.aborted) {
        for (const node of ready()) {
          if (running.size >= limit) break;
          started.add(node.id);
          const task = run(node.id, inner.signal).then(
            (value) => {
              results.set(node.id, value);
            },
            (error) => {
              if (!failure) failure = { error };
              inner.abort();
            }
          );
          running.set(
            node.id,
            task.finally(() => running.delete(node.id))
          );
        }
      }
      if (running.size === 0) {
        if (failure) break;
        if (inner.signal.aborted) break;
        if (results.size < nodes.length) throw new Error('stage graph has a dependency cycle');
        break;
      }
      await Promise.race(running.values());
    }
  } finally {
    options.signal.removeEventListener('abort', onAbort);
  }

  await Promise.all(running.values());
  if (failure) throw (failure as { error: unknown }).error;
  if (options.signal.aborted) throw new Error('build cancelled');
  return results;
}

export class Semaphore {
  private active = 0;
  private waiters: (() => void)[] = [];

  constructor(private limit: number) {}

  setLimit(limit: number): void {
    this.limit = Math.max(1, Math.floor(limit) || 1);
    this.drain();
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length) {
      this.active++;
      this.waiters.shift()!();
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) this.active++;
    else await new Promise<void>((resolve) => this.waiters.push(resolve));
    try {
      return await task();
    } finally {
      this.active--;
      this.drain();
    }
  }
}
