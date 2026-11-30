export interface Instruction {
  op: string;
  args: string;
  flags: Record<string, string[]>;
}

export interface Stage {
  index: number;
  name: string | null;
  base: string;
  baseStage: number | null;
  instructions: Instruction[];
  copyFrom: number[];
  externalRefs: string[];
  contextPaths: string[];
  argNames: string[];
}

export interface ParsedDockerfile {
  stages: Stage[];
  globalArgs: Record<string, string>;
}

function logicalLines(text: string): string[] {
  const out: string[] = [];
  let pending = '';
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!pending && (line === '' || line.startsWith('#'))) continue;
    if (pending && line.startsWith('#')) continue;
    if (line.endsWith('\\')) {
      pending += `${line.slice(0, -1).trim()} `;
      continue;
    }
    out.push((pending + line).trim());
    pending = '';
  }
  if (pending.trim()) out.push(pending.trim());
  return out;
}

function splitFlags(rest: string): { flags: Record<string, string[]>; args: string } {
  const flags: Record<string, string[]> = {};
  let args = rest;
  for (;;) {
    const match = /^--([a-zA-Z-]+)(?:=(\S*))?\s*/.exec(args);
    if (!match) break;
    (flags[match[1]] ??= []).push(match[2] ?? 'true');
    args = args.slice(match[0].length);
  }
  return { flags, args: args.trim() };
}

function substitute(text: string, vars: Record<string, string>): string {
  return text.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_, braced, fallback, bare) => {
      const name = braced ?? bare;
      const value = vars[name];
      if (value !== undefined && value !== '') return value;
      return fallback ?? value ?? '';
    }
  );
}

function parseMount(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of value.split(',')) {
    const [key, ...rest] = part.split('=');
    if (key.trim()) out[key.trim().toLowerCase()] = rest.join('=').trim();
  }
  return out;
}

function copySources(args: string): string[] {
  const trimmed = args.trim();
  let tokens: string[];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      tokens = Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      tokens = trimmed.split(/\s+/);
    }
  } else {
    tokens = trimmed.split(/\s+/);
  }
  return tokens
    .slice(0, -1)
    .filter((t) => t && !t.startsWith('<<') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(t));
}

export function parseDockerfile(
  text: string,
  buildArgs: Record<string, string> = {}
): ParsedDockerfile {
  const globalArgs: Record<string, string> = {};
  const stages: Stage[] = [];
  const names = new Map<string, number>();
  let current: Stage | null = null;

  const stageRef = (ref: string): number | null => {
    const lowered = ref.toLowerCase();
    if (names.has(lowered)) return names.get(lowered)!;
    if (/^\d+$/.test(ref) && Number(ref) < stages.length) return Number(ref);
    return null;
  };

  const addFrom = (stage: Stage, from: string) => {
    const ref = stageRef(from);
    if (ref !== null) {
      if (!stage.copyFrom.includes(ref)) stage.copyFrom.push(ref);
    } else if (!stage.externalRefs.includes(from)) {
      stage.externalRefs.push(from);
    }
  };
  const addPath = (stage: Stage, path: string) => {
    if (!stage.contextPaths.includes(path)) stage.contextPaths.push(path);
  };

  for (const line of logicalLines(text)) {
    const match = /^([A-Za-z]+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const op = match[1].toUpperCase();
    const { flags, args } = splitFlags(match[2]);

    if (op === 'ARG' && !current) {
      const [name, ...rest] = args.split('=');
      const key = name.trim();
      if (key) globalArgs[key] = buildArgs[key] ?? rest.join('=').trim();
      continue;
    }

    if (op === 'FROM') {
      const parts = args.split(/\s+/);
      const asIndex = parts.findIndex((p) => p.toUpperCase() === 'AS');
      const image = substitute(parts[0] ?? '', globalArgs);
      const name = asIndex > 0 ? (parts[asIndex + 1] ?? null) : null;
      const baseStage = stageRef(image);
      current = {
        index: stages.length,
        name,
        base: image,
        baseStage,
        instructions: [],
        copyFrom: [],
        externalRefs: baseStage === null && image.toLowerCase() !== 'scratch' ? [image] : [],
        contextPaths: [],
        argNames: []
      };
      stages.push(current);
      if (name) names.set(name.toLowerCase(), current.index);
      continue;
    }

    if (!current) continue;
    current.instructions.push({ op, args, flags });

    if (op === 'ARG') {
      const key = args.split('=')[0].trim();
      if (key && !current.argNames.includes(key)) current.argNames.push(key);
    } else if (op === 'COPY' || op === 'ADD') {
      const from = flags.from?.[0];
      if (from !== undefined) addFrom(current, from);
      else for (const source of copySources(args)) addPath(current, source);
    } else if (op === 'RUN') {
      for (const value of flags.mount ?? []) {
        const mount = parseMount(value);
        const type = mount.type ?? 'bind';
        if (type === 'bind') {
          if (mount.from !== undefined) addFrom(current, mount.from);
          else addPath(current, mount.source ?? mount.src ?? '.');
        }
      }
    }
  }

  if (stages.length === 0) throw new Error('Dockerfile has no FROM instruction');
  return { stages, globalArgs };
}

export function stageDeps(stage: Stage): number[] {
  const deps = [...stage.copyFrom];
  if (stage.baseStage !== null && !deps.includes(stage.baseStage)) deps.push(stage.baseStage);
  return deps.sort((a, b) => a - b);
}

export function planStages(stages: Stage[], target?: string | null): Stage[] {
  let goal = stages.length - 1;
  if (target) {
    const found = stages.find((s) => s.name?.toLowerCase() === target.toLowerCase());
    if (!found) throw new Error(`target stage "${target}" not found in the Dockerfile`);
    goal = found.index;
  }
  const needed = new Set<number>();
  const visit = (index: number) => {
    if (needed.has(index)) return;
    needed.add(index);
    for (const dep of stageDeps(stages[index])) visit(dep);
  };
  visit(goal);
  return stages.filter((s) => needed.has(s.index));
}

export function stageLabel(stage: Stage): string {
  return stage.name ?? String(stage.index);
}
