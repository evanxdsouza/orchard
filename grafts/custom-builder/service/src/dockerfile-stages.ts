import { parseDockerfile, stageDeps } from '../../server/src/dockerfile';

export interface SplitDockerfile {
  preamble: string[];
  stages: string[][];
}

const isFrom = (instruction: string) => /^\s*FROM\s/i.test(instruction);

function instructions(text: string): string[][] {
  const out: string[][] = [];
  let current: string[] | null = null;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (current) {
      current.push(line);
      if (!/\\\s*$/.test(line)) current = null;
      continue;
    }
    current = [line];
    out.push(current);
    if (!/\\\s*$/.test(line) || line.trim().startsWith('#')) current = null;
  }
  return out;
}

export function splitDockerfile(text: string): SplitDockerfile {
  const preamble: string[] = [];
  const stages: string[][] = [];
  for (const instruction of instructions(text)) {
    const joined = instruction.join('\n');
    if (isFrom(joined)) stages.push([]);
    const target = stages.length ? stages[stages.length - 1] : preamble;
    target.push(...instruction);
  }
  return { preamble, stages };
}

export function injectArgs(text: string, keys: string[]): string {
  if (keys.length === 0) return text;
  for (const key of keys) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid build arg name ${key}`);
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let index = 0;
  for (const instruction of instructions(text)) {
    if (isFrom(instruction.join('\n'))) {
      lines.splice(index + instruction.length, 0, ...keys.map((key) => `ARG ${key}`));
      return lines.join('\n');
    }
    index += instruction.length;
  }
  return text;
}

function joinContinuations(instruction: string[]): string {
  return instruction
    .filter((line, i) => i === 0 || !line.trim().startsWith('#'))
    .map((line, i, all) => (i < all.length - 1 ? line.replace(/\\\s*$/, '').trim() : line.trim()))
    .join(' ')
    .trim();
}

function mapFrom(value: string, refs: Map<string, string>): string {
  return refs.get(value.toLowerCase()) ?? value;
}

function rewriteInstruction(text: string, refs: Map<string, string>): string {
  const head = /^(FROM)(\s+)((?:--\S+\s+)*)(\S+)/i.exec(text);
  if (head) {
    return `${head[1]}${head[2]}${head[3]}${mapFrom(head[4], refs)}${text.slice(head[0].length)}`;
  }
  const flagged = /^(COPY|ADD|RUN)(\s+)((?:--\S+\s+)*)/i.exec(text);
  if (!flagged) return text;
  const flags = flagged[3]
    .replace(/--from=(\S+)/gi, (_, value: string) => `--from=${mapFrom(value, refs)}`)
    .replace(/--mount=(\S+)/gi, (_, value: string) => {
      const parts = value.split(',').map((part) => {
        const [key, ...rest] = part.split('=');
        return key.trim().toLowerCase() === 'from' ? `from=${mapFrom(rest.join('='), refs)}` : part;
      });
      return `--mount=${parts.join(',')}`;
    });
  return `${flagged[1]}${flagged[2]}${flags}${text.slice(flagged[0].length)}`;
}

export function stageDockerfile(
  dockerfile: string,
  stageIndex: number,
  imageFor: (stageIndex: number) => string
): string {
  const { stages } = parseDockerfile(dockerfile);
  const stage = stages[stageIndex];
  if (!stage) throw new Error(`the Dockerfile has no stage ${stageIndex}`);
  const refs = new Map<string, string>();
  for (const dep of stageDeps(stage)) {
    const ref = imageFor(dep);
    refs.set(String(dep), ref);
    const name = stages[dep].name;
    if (name) refs.set(name.toLowerCase(), ref);
  }
  const split = splitDockerfile(dockerfile);
  const block = split.stages[stageIndex];
  if (!block) throw new Error(`the Dockerfile has no stage ${stageIndex}`);
  const rewritten = instructions(block.join('\n'))
    .filter((instruction) => instruction.some((line) => line.trim() !== ''))
    .filter((instruction) => !instruction[0].trim().startsWith('#'))
    .map((instruction) => rewriteInstruction(joinContinuations(instruction), refs));
  return [...split.preamble, ...rewritten, ''].join('\n');
}
