import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDockerfile, planStages, stageDeps } from '../server/src/dockerfile';
import { DOCKERFILE } from './support';

test('stages, named copies and context paths are extracted', () => {
  const { stages } = parseDockerfile(DOCKERFILE);
  assert.deepEqual(
    stages.map((s) => s.name),
    ['deps', 'assets', 'builder', 'runner']
  );
  assert.deepEqual(stages[2].copyFrom, [0, 1]);
  assert.deepEqual(stages[3].copyFrom, [2]);
  assert.deepEqual(stages[0].contextPaths, ['package.json']);
  assert.deepEqual(stages[2].contextPaths, ['.']);
  assert.deepEqual(stageDeps(stages[2]), [0, 1]);
  assert.deepEqual(stageDeps(stages[0]), []);
});

test('FROM another stage is a dependency, not an external image', () => {
  const { stages } = parseDockerfile('FROM alpine AS base\nRUN a\nFROM base AS next\nRUN b\n');
  assert.equal(stages[1].baseStage, 0);
  assert.deepEqual(stages[1].externalRefs, []);
  assert.deepEqual(stages[0].externalRefs, ['alpine']);
  assert.deepEqual(stageDeps(stages[1]), [0]);
});

test('global ARGs substitute into FROM, with build args winning and defaults as fallback', () => {
  const text = 'ARG NODE=20\nARG REGISTRY\nFROM ${REGISTRY}node:${NODE} AS a\nRUN x\n';
  assert.equal(parseDockerfile(text).stages[0].base, 'node:20');
  assert.equal(
    parseDockerfile(text, { NODE: '22', REGISTRY: 'mirror/' }).stages[0].base,
    'mirror/node:22'
  );
});

test('line continuations, comments and JSON-form COPY are handled', () => {
  const text =
    'FROM alpine\n# comment\nRUN a \\\n  && b\nCOPY [ "src dir/a.txt", "/dst/" ]\nCOPY --from=ghcr.io/x/y /bin/z /bin/z\n';
  const [stage] = parseDockerfile(text).stages;
  assert.equal(stage.instructions[0].args, 'a && b');
  assert.deepEqual(stage.contextPaths, ['src dir/a.txt']);
  assert.deepEqual(stage.externalRefs, ['alpine', 'ghcr.io/x/y']);
});

test('planning keeps only the stages the target needs, in source order', () => {
  const { stages } = parseDockerfile(DOCKERFILE);
  assert.deepEqual(
    planStages(stages).map((s) => s.name),
    ['deps', 'assets', 'builder', 'runner']
  );
  assert.deepEqual(
    planStages(stages, 'assets').map((s) => s.name),
    ['assets']
  );
  assert.deepEqual(
    planStages(stages, 'BUILDER').map((s) => s.name),
    ['deps', 'assets', 'builder']
  );
  assert.throws(() => planStages(stages, 'missing'), /not found/);
});

test('an empty Dockerfile is rejected', () => {
  assert.throws(() => parseDockerfile('# nothing\n'), /no FROM/);
});

test('every --mount flag is kept: bind sources become context paths, from= becomes a dependency, caches and secrets are ignored', () => {
  const text = [
    'FROM alpine AS tools',
    'RUN true',
    'FROM alpine AS app',
    'RUN --mount=type=bind,source=src,target=/s --mount=type=bind,from=tools,target=/t --mount=type=cache,target=/c --mount=type=secret,id=tok make',
    'RUN --mount=target=/x make'
  ].join('\n');
  const [, app] = parseDockerfile(text).stages;
  assert.deepEqual(app.copyFrom, [0]);
  assert.deepEqual(app.contextPaths, ['src', '.']);
  assert.equal(app.instructions[0].flags.mount.length, 4);
});
