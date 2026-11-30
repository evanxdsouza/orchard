interface Vertex {
  digest: string;
  name?: string;
  started?: string | null;
  completed?: string | null;
  cached?: boolean;
  error?: string;
}

interface ProgressMessage {
  vertexes?: Vertex[];
  logs?: { vertex: string; data?: string }[];
  warnings?: { short?: string }[];
}

const decode = (value: string | undefined): string =>
  value ? Buffer.from(value, 'base64').toString('utf8') : '';

export interface ProgressTranscoder {
  feed(line: string): string[];
  flush(): string[];
}

export function createProgressTranscoder(): ProgressTranscoder {
  const names = new Map<string, string>();
  const started = new Set<string>();
  const finished = new Set<string>();
  const pending = new Map<string, string>();

  const feed = (line: string): string[] => {
    let message: ProgressMessage;
    try {
      message = JSON.parse(line) as ProgressMessage;
    } catch {
      return line.trim() ? [line] : [];
    }
    const out: string[] = [];
    for (const vertex of message.vertexes ?? []) {
      if (vertex.name) names.set(vertex.digest, vertex.name);
      const name = names.get(vertex.digest) ?? vertex.digest.slice(0, 12);
      if (vertex.started && !started.has(vertex.digest)) {
        started.add(vertex.digest);
        out.push(name);
      }
      if (vertex.completed && !finished.has(vertex.digest)) {
        finished.add(vertex.digest);
        if (vertex.error) out.push(`ERROR: ${name}: ${vertex.error}`);
        else if (vertex.cached) out.push(`CACHED ${name}`);
      }
    }
    for (const entry of message.logs ?? []) {
      const text = (pending.get(entry.vertex) ?? '') + decode(entry.data);
      const lines = text.split('\n');
      pending.set(entry.vertex, lines.pop() ?? '');
      for (const logLine of lines) if (logLine) out.push(logLine);
    }
    for (const warning of message.warnings ?? []) {
      const text = decode(warning.short);
      if (text) out.push(`WARNING: ${text}`);
    }
    return out;
  };

  const flush = (): string[] => {
    const rest = [...pending.values()].filter(Boolean);
    pending.clear();
    return rest;
  };

  return { feed, flush };
}
