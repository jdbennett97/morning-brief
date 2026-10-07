// The rating queue (docs/DESIGN.md §3.10). Taps wait in localStorage and go out in batches, 2 s
// after the last tap and at most 8 s after the first, one request at a time. They stay queued until
// the server confirms them, so a bad connection or a closed tab loses nothing.
//
// send(batch) resolves 'done' (stored, or malformed: retrying won't help), 'retry' (try again
// later, backing off) or 'stop' (wait for start(), e.g. after the password is entered again).

export function createQueue({
  send,
  storage = globalThis.localStorage,
  key = 'brief_queue',
  now = () => Date.now(),
  newId = () => crypto.randomUUID(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  idleMs = 2000,
  maxWaitMs = 8000,
  retryMs = [2000, 5000, 15000, 30000],
  batchMax = 50,
  onChange = () => {},
}) {
  let timer = null;
  let first = null; // when the oldest unsent tap was added
  let busy = false;
  let failures = 0;
  const load = () => {
    try {
      return JSON.parse(storage.getItem(key)) ?? [];
    } catch {
      return [];
    }
  };
  const save = (q) => storage.setItem(key, JSON.stringify(q));
  const report = () => onChange(load().length, failures); // how many wait, and failed sends in a row
  const arm = (ms) => {
    clearTimer(timer);
    timer = setTimer(flush, Math.max(0, ms));
  };

  function add(tap) {
    save([...load(), { tap_id: newId(), at: new Date(now()).toISOString(), ...tap }]);
    first ??= now();
    if (!busy) arm(Math.min(idleMs, first + maxWaitMs - now()));
    report();
  }

  async function flush() {
    if (busy) return; // the send in flight arms the next one when it ends
    clearTimer(timer); // a flush from outside replaces the armed one
    timer = null;
    const batch = load().slice(0, batchMax);
    if (!batch.length) return;
    busy = true;
    first = null;
    let result;
    try {
      result = await send(batch);
    } catch {
      result = 'retry'; // offline
    }
    busy = false;
    if (result === 'done') {
      const sent = new Set(batch.map((t) => t.tap_id));
      save(load().filter((t) => !sent.has(t.tap_id)));
      failures = 0;
    } else if (result === 'retry') failures++;
    if (result !== 'stop' && load().length)
      arm(result === 'done' ? 0 : retryMs[Math.min(failures, retryMs.length) - 1]);
    report();
  }

  return {
    add,
    flush,
    start: () => load().length && arm(0),
    pending: () => load().length,
  };
}
