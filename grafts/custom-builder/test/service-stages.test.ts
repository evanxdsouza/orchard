import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDockerfile } from '../server/src/dockerfile';
import { injectArgs, splitDockerfile, stageDockerfile } from '../service/src/dockerfile-stages';
import { createProgressTranscoder } from '../service/src/progress';
import { DOCKERFILE } from './support';

const image = (dep: number) => `reg:5000/orchard/cache:s-${dep}`;

test('a stage Dockerfile keeps only that stage, with named and numbered deps pointed at cached images', () => {
  const text = stageDockerfile(DOCKERFILE, 2, image);
  assert.match(text, /^FROM node:20 AS builder$/m);
  assert.match(text, /COPY --from=reg:5000\/orchard\/cache:s-0 \/node_modules \/node_modules/);
  assert.match(text, /COPY --from=reg:5000\/orchard\/cache:s-1 \/out \/out/);
  assert.ok(!text.includes('npm ci'));
  assert.ok(!text.includes('build-assets'));
  assert.ok(!text.includes('AS runner'));
  assert.doesNotThrow(() => parseDockerfile(text));
});

test('FROM another stage becomes FROM the cached image, and RUN mounts follow', () => {
  const df =
    'FROM alpine AS tools\nRUN true\nFROM tools AS app\nRUN --mount=type=bind,from=tools,target=/t --mount=type=cache,target=/c use\n';
  const text = stageDockerfile(df, 1, image);
  assert.match(text, /^FROM reg:5000\/orchard\/cache:s-0 AS app$/m);
  assert.match(
    text,
    /--mount=type=bind,from=reg:5000\/orchard\/cache:s-0,target=\/t --mount=type=cache,target=\/c/
  );
});

test('global ARGs stay ahead of the stage so FROM substitution still works', () => {
  const df = 'ARG NODE=20\nFROM node:${NODE} AS a\nRUN x\nFROM alpine AS b\nRUN y\n';
  const text = stageDockerfile(df, 1, image);
  assert.ok(text.startsWith('ARG NODE=20\n'));
  assert.ok(!text.includes('RUN x'));
});

test('continuations are joined and comments dropped without breaking the instruction', () => {
  const df =
    'FROM alpine AS a\n# note\nRUN a \\\n  && b\nCOPY --from=a /x /y\nFROM alpine AS c\nCOPY --from=a /x /y\n';
  const text = stageDockerfile(df, 1, image);
  assert.match(text, /COPY --from=reg:5000\/orchard\/cache:s-0 \/x \/y/);
  assert.equal(splitDockerfile(df).stages.length, 2);
  const first = stageDockerfile(df, 0, image);
  assert.match(first, /RUN a && b/);
});

test('build args are declared inside the first stage, after its FROM, and bad names are refused', () => {
  const df = 'ARG G=1\nFROM alpine AS a\nRUN x\nFROM alpine AS b\n';
  const out = injectArgs(df, ['API_URL', 'MODE']);
  assert.equal(out, 'ARG G=1\nFROM alpine AS a\nARG API_URL\nARG MODE\nRUN x\nFROM alpine AS b\n');
  assert.equal(injectArgs(df, []), df);
  assert.throws(() => injectArgs(df, ['bad name']), /invalid build arg/);
  const wrapped = injectArgs('FROM alpine \\\n  AS a\nRUN x\n', ['K']);
  assert.match(wrapped, /AS a\nARG K\nRUN x/);
});

test('a dependency with no image is an error, not a silent unpinned reference', () => {
  assert.throws(() => stageDockerfile(DOCKERFILE, 9, image), /no stage 9/);
});

const b64 = (s: string) => Buffer.from(s).toString('base64');

test('buildkit rawjson becomes step lines: start, CACHED, ERROR, and complete log lines only', () => {
  const t = createProgressTranscoder();
  const lines = [
    ...t.feed(
      JSON.stringify({
        vertexes: [
          { digest: 'sha256:a', name: '[1/2] RUN npm ci', started: '2026-01-01T00:00:00Z' }
        ]
      })
    ),
    ...t.feed(JSON.stringify({ logs: [{ vertex: 'sha256:a', data: b64('added 10 pa') }] })),
    ...t.feed(JSON.stringify({ logs: [{ vertex: 'sha256:a', data: b64('ckages\nnext') }] })),
    ...t.feed(
      JSON.stringify({
        vertexes: [
          { digest: 'sha256:b', name: 'COPY . .', started: 'x', completed: 'y', cached: true }
        ]
      })
    ),
    ...t.feed(
      JSON.stringify({
        vertexes: [{ digest: 'sha256:a', completed: 'z', error: 'process exited 1' }]
      })
    ),
    ...t.feed(JSON.stringify({ warnings: [{ short: b64('FromAsCasing') }] })),
    ...t.feed('not json at all')
  ];
  assert.deepEqual(lines, [
    '[1/2] RUN npm ci',
    'added 10 packages',
    'COPY . .',
    'CACHED COPY . .',
    'ERROR: [1/2] RUN npm ci: process exited 1',
    'WARNING: FromAsCasing',
    'not json at all'
  ]);
  assert.deepEqual(t.flush(), ['next']);
  assert.deepEqual(t.flush(), []);
});
