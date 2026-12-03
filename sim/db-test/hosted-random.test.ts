// Hosted server: seeded sequences of posts for two bays, with restarts at random points (test 11).
// What a restarted server answers is what the live one answered, and both are what the library says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admin, closeAll, copies, expectedView, getRounds, newKey, postShots, startHosted, withDatabase } from './hosted-helper.js';

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BUDGET_MS = Number(process.env.SIM_RANDOM_BUDGET_MS ?? 60_000);

interface Model {
  stream: string;
  next: number;
  bodies: number[];
  last?: { n: number; copy: number; counts: unknown };
}

test('11. seeded sequences with restarts at random points', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run = await startHosted(db);
    const started = Date.now();
    let seeds = 0;
    let steps = 0;
    let restarts = 0;
    try {
      for (let seed = 1; Date.now() - started < BUDGET_MS && seed <= 60; seed++) {
        const rnd = prng(seed);
        const pick = (n: number): number => Math.floor(rnd() * n);
        const bays = [`seed${seed}-a`, `seed${seed}-b`];
        const keys = [await newKey(c, bays[0]!), await newKey(c, bays[1]!)];
        // what each bay has taken, as the test sees it: the model
        const taken: Model[] = bays.map((_, i) => ({ stream: `${seed.toString(16).padStart(8, '0')}${i}`.padEnd(16, 'f'), next: 1, bodies: [] }));
        const answers: Array<string | undefined> = [undefined, undefined];
        const check = async (i: number): Promise<void> => {
          const g = await getRounds(run.base, bays[i]!, keys[i]!);
          assert.equal(g.status, 200);
          assert.equal(g.text, expectedView(taken[i]!.bodies.map((k) => copies[k]!.records)), `seed ${seed} bay ${i}: the answer is what the library says`);
          answers[i] = g.text;
        };
        for (let step = 0; step < 24; step++) {
          steps++;
          const i = pick(2);
          const t = taken[i]!;
          const roll = rnd();
          if (roll < 0.55) {
            const copy = pick(copies.length);
            const r = await postShots(run.base, bays[i]!, keys[i]!, t.stream, t.next, copies[copy]!.records);
            assert.equal(r.status, 200, `seed ${seed} step ${step}`);
            t.last = { n: t.next, copy, counts: r.body };
            t.bodies.push(copy);
            t.next++;
          } else if (roll < 0.7 && t.last) {
            const r = await postShots(run.base, bays[i]!, keys[i]!, t.stream, t.last.n, copies[t.last.copy]!.records);
            assert.equal(r.status, 200);
            assert.deepEqual(r.body, t.last.counts, `seed ${seed} step ${step}: a repeat answers as the first time`);
          } else if (roll < 0.85) {
            const wrong = t.next + 1 + pick(3);
            const r = await postShots(run.base, bays[i]!, keys[i]!, t.stream, wrong, copies[pick(copies.length)]!.records);
            assert.equal(r.status, 409, `seed ${seed} step ${step}: number ${wrong} while next is ${t.next}`);
          } else {
            // restart at a random point: the answers before and after are the same bytes, for both bays
            for (const j of [0, 1]) await check(j);
            const before = [...answers];
            await run.hosted.close();
            run = await startHosted(db);
            restarts++;
            for (const j of [0, 1]) {
              const g = await getRounds(run.base, bays[j]!, keys[j]!);
              assert.equal(g.text, before[j], `seed ${seed} bay ${j}: a restart answers what the live server answered`);
            }
            const l = t.last;
            if (l) {
              const r = await postShots(run.base, bays[i]!, keys[i]!, t.stream, l.n, copies[l.copy]!.records);
              assert.deepEqual(r.body, l.counts, `seed ${seed}: the last post answers the same after a restart`);
            }
          }
        }
        await check(0);
        await check(1);
        seeds++;
      }
      console.log(`random sequences: ${seeds} seeds, ${steps} steps, ${restarts} restarts in ${Date.now() - started} ms`);
      assert.ok(seeds >= 3, 'at least a few seeds fit in the time');
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
