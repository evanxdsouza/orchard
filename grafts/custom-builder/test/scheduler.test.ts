import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Semaphore, runGraph } from '../server/src/scheduler';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('independent nodes run together, bounded by concurrency, and dependents wait', async () => {
  const order: string[] = [];
  let active = 0;
  let peak = 0;
  const nodes = [
    { id: 0, deps: [] },
    { id: 1, deps: [] },
    { id: 2, deps: [] },
    { id: 3, deps: [0, 1, 2] }
  ];
  const results = await runGraph(
    nodes,
    async (id) => {
      active++;
      peak = Math.max(peak, active);
      order.push(`start ${id}`);
      await sleep(10);
      order.push(`end ${id}`);
      active--;
      return id * 10;
    },
    { concurrency: 2, signal: new AbortController().signal }
  );
  assert.equal(peak, 2);
  assert.equal(results.get(3), 30);
  assert.ok(
    order.indexOf('start 3') > Math.max(...[0, 1, 2].map((i) => order.indexOf(`end ${i}`)))
  );
});

test('a failure aborts running siblings, starts nothing new and rethrows the first error', async () => {
  const started: number[] = [];
  let siblingAborted = false;
  await assert.rejects(
    runGraph(
      [
        { id: 0, deps: [] },
        { id: 1, deps: [] },
        { id: 2, deps: [0] }
      ],
      async (id, signal) => {
        started.push(id);
        if (id === 0) {
          await sleep(5);
          throw new Error('boom');
        }
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => {
            siblingAborted = true;
            resolve();
          })
        );
        return id;
      },
      { concurrency: 4, signal: new AbortController().signal }
    ),
    /boom/
  );
  assert.deepEqual(started.sort(), [0, 1]);
  assert.equal(siblingAborted, true);
});

test('an outer abort stops the graph with a cancellation error', async () => {
  const outer = new AbortController();
  const run = runGraph(
    [{ id: 0, deps: [] }],
    (_id, signal) =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('stopped')))
      ),
    { concurrency: 1, signal: outer.signal }
  );
  setTimeout(() => outer.abort(), 5);
  await assert.rejects(run, /stopped/);
});

test('cycles and unknown dependencies are rejected', async () => {
  const opts = { concurrency: 2, signal: new AbortController().signal };
  await assert.rejects(
    runGraph(
      [
        { id: 0, deps: [1] },
        { id: 1, deps: [0] }
      ],
      async () => 1,
      opts
    ),
    /cycle/
  );
  await assert.rejects(
    runGraph([{ id: 0, deps: [9] }], async () => 1, opts),
    /unknown stage 9/
  );
});

test('the semaphore never runs more than its limit', async () => {
  const gate = new Semaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      gate.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await sleep(5);
        active--;
      })
    )
  );
  assert.equal(peak, 2);
});
