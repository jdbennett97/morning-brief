import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../site/queue.js';

/** A clock and timers the test moves by hand, and an in-memory localStorage. */
function world() {
  let now = 0;
  let timers = [];
  let id = 0;
  const data = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms, id: ++id };
      timers.push(t);
      return t.id;
    },
    clearTimer: (tid) => {
      timers = timers.filter((t) => t.id !== tid);
    },
    storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) },
    /** Move the clock to `to`, running due timers (and letting their sends settle) in order. */
    async until(to) {
      for (;;) {
        const due = timers.filter((t) => t.at <= to).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        await due.fn();
        for (let i = 0; i < 5; i++) await null;
      }
      now = to;
    },
  };
}

function setup(answers = []) {
  const w = world();
  const sent = [];
  let n = 0;
  const queue = createQueue({
    send: async (batch) => {
      sent.push(batch);
      return answers.shift() ?? 'done';
    },
    storage: w.storage,
    now: w.now,
    setTimer: w.setTimer,
    clearTimer: w.clearTimer,
    newId: () => `tap-${++n}`,
  });
  return { w, sent, queue };
}

test('rating queue: 20 taps in 10 s go out in at most 3 requests, all of them, each once (M1 gate)', async () => {
  const { w, sent, queue } = setup();
  for (let i = 0; i < 20; i++) {
    await w.until(i * 500);
    queue.add({ edition: '2026-10-06', story_id: `s${i}`, rating: 'up' });
  }
  await w.until(30_000);
  assert.ok(sent.length <= 3, `${sent.length} requests`);
  assert.deepEqual(
    sent.flat().map((t) => t.story_id),
    Array.from({ length: 20 }, (_, i) => `s${i}`),
  );
  assert.equal(new Set(sent.flat().map((t) => t.tap_id)).size, 20);
  assert.equal(queue.pending(), 0);
});

test('rating queue: a lone tap waits 2 s; a failed send keeps the taps and retries with backoff', async () => {
  const { w, sent, queue } = setup(['retry', 'retry', 'done']);
  queue.add({ story_id: 'a', rating: 'down' });
  await w.until(1999);
  assert.equal(sent.length, 0);
  await w.until(2000);
  assert.equal(sent.length, 1);
  assert.equal(queue.pending(), 1); // not confirmed
  await w.until(2000 + 2000); // first retry after 2 s
  assert.equal(sent.length, 2);
  await w.until(4000 + 4999);
  assert.equal(sent.length, 2); // the second waits 5 s
  await w.until(9000);
  assert.equal(sent.length, 3);
  assert.equal(queue.pending(), 0);
  assert.deepEqual(
    sent.map((b) => b.map((t) => t.tap_id)),
    [['tap-1'], ['tap-1'], ['tap-1']], // the same tap each time, so the server stores it once
  );
});

test('rating queue: "stop" waits for start(); taps survive a reload (storage), and an offline send is a retry', async () => {
  const w = world();
  const sent = [];
  const answers = ['stop', 'done'];
  const make = () =>
    createQueue({
      send: async (batch) => {
        sent.push(batch);
        const a = answers.shift();
        if (a === 'offline') throw new TypeError('Failed to fetch');
        return a ?? 'done';
      },
      storage: w.storage,
      now: w.now,
      setTimer: w.setTimer,
      clearTimer: w.clearTimer,
    });
  const queue = make();
  queue.add({ story_id: 'a', rating: 'up' });
  await w.until(60_000);
  assert.equal(sent.length, 1);
  assert.equal(queue.pending(), 1); // waiting for the password

  const reloaded = make(); // a new page load reads the same storage
  assert.equal(reloaded.pending(), 1);
  reloaded.start();
  await w.until(60_000);
  assert.equal(sent.length, 2);
  assert.equal(reloaded.pending(), 0);

  answers.push('offline');
  reloaded.add({ story_id: 'b', rating: 'up' });
  await w.until(62_000);
  assert.equal(reloaded.pending(), 1);
  await w.until(64_000);
  assert.equal(reloaded.pending(), 0);
});

test('rating queue: a flush from outside (the page being hidden) replaces the armed send instead of adding one', async () => {
  const { w, sent, queue } = setup(['retry', 'done']);
  queue.add({ story_id: 'a', rating: 'up' }); // armed for 2 s
  await w.until(1000);
  await queue.flush(); // the tab goes to the background first; the send fails
  assert.equal(sent.length, 1);
  await w.until(2500);
  assert.equal(sent.length, 1); // the old 2 s timer is gone: the retry waits its 2 s, until 3 s
  await w.until(3000);
  assert.equal(sent.length, 2);
  assert.equal(queue.pending(), 0);
});
