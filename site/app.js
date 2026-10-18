// Morning Brief: the phone page (docs/DESIGN.md §3.8). Behind the password gate it renders the
// day's edition (digest v2) from /api/digest: the stat line, banner and notices, the cards, the
// headline list and the collapsed "Didn't make the cut" list. Every card and list story has
// one-tap thumbs, and every cut story a "Should've been in" button; taps go out through the
// rating queue (queue.js). The listen button reads an article aloud with the browser's speech.

import { createQueue } from './queue.js';

const $ = (id) => document.getElementById(id);
const KEY = 'brief_secret';
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const href = (u) => (/^https?:\/\//i.test(u ?? '') ? esc(u) : '#'); // never a javascript: link from a feed
const kind = (k) => String(k ?? '').replace(/_/g, ' ');
const secret = () => localStorage.getItem(KEY) ?? '';
const dateLabel = (day) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });

// Lucide icons (ISC license), inline so the page loads no script from elsewhere.
const ICONS = {
  up: '<path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>',
  down: '<path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/>',
  play: '<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.364 18.364a9 9 0 0 0 0-12.728"/>',
  stop: '<rect width="18" height="18" x="3" y="3" rx="2"/>',
  wait: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
};
const icon = (name) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

let edition = null; // the edition on screen
let votes = {}; // story id -> { rating, note, sentNote }, for that edition, kept in localStorage
const votesKey = () => `brief_votes:${edition.edition}`;
const saveVotes = () => localStorage.setItem(votesKey(), JSON.stringify(votes));

const queue = createQueue({
  async send(batch) {
    if (!secret()) return 'stop'; // locked: the taps wait for the key
    const body = JSON.stringify({ ratings: batch });
    const res = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-digest-key': secret() },
      body,
      keepalive: new Blob([body]).size < 60_000, // a batch sent as the page is hidden still arrives (64 KiB limit)
    });
    if (res.status === 401) {
      lock("That key didn't work. Enter it again to send your ratings.");
      return 'stop';
    }
    return res.ok || res.status === 400 ? 'done' : 'retry';
  },
  onChange(waiting, failures) {
    $('sync').hidden = !(waiting && failures);
    $('sync').textContent = `${waiting} rating${waiting === 1 ? '' : 's'} waiting to send`;
  },
});

// ---- the gate ----

function lock(message = '') {
  $('app').hidden = true;
  $('gate').hidden = false;
  $('gateErr').textContent = message;
  $('secret').value = '';
  $('secret').focus();
}

$('gateForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const s = $('secret').value.trim();
  if (!s) {
    $('gateErr').textContent = 'Enter your key.';
    return;
  }
  localStorage.setItem(KEY, s);
  load();
});
$('lock').addEventListener('click', () => {
  localStorage.removeItem(KEY);
  speechSynthesis.cancel();
  lock();
});

async function load() {
  $('gate').hidden = true;
  $('app').hidden = false;
  const content = $('content');
  content.innerHTML = '<div class="status">Loading…</div>';
  let res;
  try {
    res = await fetch('/api/digest', { headers: { 'x-digest-key': secret() }, cache: 'no-store' });
  } catch {
    content.innerHTML = '<div class="status">Network error. Reload to try again.</div>';
    return;
  }
  if (res.status === 401) {
    localStorage.removeItem(KEY);
    lock("That key didn't work. Try again.");
    return;
  }
  if (res.status === 404) {
    content.innerHTML = '<div class="status">No brief yet. The first one arrives after the morning run.</div>';
    return;
  }
  if (!res.ok) {
    content.innerHTML = `<div class="status">Couldn't load the brief (error ${res.status}).</div>`;
    return;
  }
  const { today, edition: ed } = await res.json();
  render(ed, today);
  queue.start();
}

// ---- the edition ----

function render(ed, today) {
  edition = ed;
  try {
    votes = JSON.parse(localStorage.getItem(votesKey())) ?? {};
  } catch {
    votes = {};
  }
  $('date').textContent = dateLabel(ed.edition);
  const H = [];
  if (ed.edition < today)
    H.push(`<p class="banner stale">Today's brief isn't out yet. This is ${esc(dateLabel(ed.edition))}'s.</p>`);
  if (ed.summary?.line) H.push(`<p class="stat">${esc(ed.summary.line)}</p>`);
  if (ed.banner) H.push(`<p class="banner ${esc(ed.status)}">${esc(ed.banner)}</p>`);
  if (ed.notices?.length) H.push(`<ul class="notices">${ed.notices.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`);
  const cards = (ed.tiers ?? []).flatMap((t) => t.stories);
  for (const tier of ed.tiers ?? []) if (tier.stories.length) H.push(section(tier.title), ...tier.stories.map(card));
  if (ed.unranked?.length)
    H.push(
      section('Confirmed releases (unranked)'),
      ...ed.unranked.map((x) => `<div class="li">${headline(x.headline, x.url, null)}</div>`),
    );
  if (ed.list?.length) H.push(section('More headlines'), ...ed.list.map(listItem));
  if (!cards.length && !ed.list?.length && !ed.unranked?.length)
    H.push('<div class="status">Nothing cleared the bar today.</div>');
  if (ed.below_cut?.length) H.push(cut(ed.below_cut));
  $('content').innerHTML = H.join('');
  const at = new Date(ed.generated_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  $('foot').textContent = `Generated at ${at} · ${ed.status}`;
  for (const id of Object.keys(votes)) sendNote(id); // a note typed just before the page closed
}

const section = (title) => `<div class="section-title">${esc(title)}</div>`;

const headline = (text, url, followup) =>
  `<a class="t" href="${href(url)}" target="_blank" rel="noopener">${esc(text)}</a>${followup ? '<span class="pill">Update</span>' : ''}`;

// What an update adds, in plain sight: a phone has no hover.
const shortDate = (day) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const whatsNew = (followup) =>
  followup?.new_info
    ? `<p class="update"><strong>${followup.shown_date ? `New since ${esc(shortDate(followup.shown_date))}` : "What's new"}:</strong> ${esc(followup.new_info)}</p>`
    : '';

function actions(id, url) {
  const v = votes[id]?.rating;
  const thumb = (rating, label) =>
    `<button class="btn ${rating}${v === rating ? ' on' : ''}" type="button" data-id="${esc(id)}" data-rate="${rating}" aria-label="${label}" aria-pressed="${v === rating}">${icon(rating)}</button>`;
  return `<div class="actions">
    <button class="btn play" type="button" data-url="${href(url)}" aria-label="Listen to the article">${icon('play')}</button>
    <div class="spacer"></div>${thumb('up', 'Good pick')}${thumb('down', 'Not for me')}
  </div>
  <div class="notewrap"${v === 'up' || v === 'down' ? '' : ' hidden'}><input data-note="${esc(id)}" maxlength="500" placeholder="Why? (optional)" value="${esc(votes[id]?.note ?? '')}"></div>`;
}

function card(c) {
  const source = [c.primary?.label, c.signals_label].filter(Boolean).map(esc).join(' · ');
  const links = (c.links ?? [])
    .slice(0, 4)
    .map((l) => `<a href="${href(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`);
  return `<article class="item">
    ${headline(c.headline, c.primary?.url, c.followup)}
    <div class="meta"><span class="src-pill">${esc(kind(c.kind))}</span><span>${source}</span></div>
    ${whatsNew(c.followup)}
    <p class="summary">${esc(c.summary)}</p>
    ${c.why_it_matters ? `<p class="why">${esc(c.why_it_matters)}</p>` : ''}
    ${links.length ? `<div class="links">${links.join(' · ')}</div>` : ''}
    ${actions(c.story_id, c.primary?.url)}
  </article>`;
}

function listItem(x) {
  return `<div class="li">
    ${headline(x.headline, x.primary?.url, x.followup)}
    <div class="meta"><span class="src-pill">${esc(kind(x.kind))}</span><span>${esc(x.primary?.label)}</span></div>
    ${whatsNew(x.followup)}
    <p class="summary">${esc(x.summary)}</p>
    ${actions(x.id, x.primary?.url)}
  </div>`;
}

function cut(items) {
  const row = (x) => {
    const on = votes[x.id]?.rating === 'miss';
    return `<div class="cut-item">
      <div><a href="${href(x.url)}" target="_blank" rel="noopener">${esc(x.headline)}</a><div class="reason">${esc(x.reason)}</div></div>
      <button class="btn miss${on ? ' on' : ''}" type="button" data-id="${esc(x.id)}" data-rate="miss" aria-pressed="${on}">${on ? 'Marked' : "Should've been in"}</button>
    </div>`;
  };
  return `<details class="cut"><summary>Didn't make the cut (${items.length})</summary>${items.map(row).join('')}</details>`;
}

// ---- ratings ----

/** A tap: the same rating again clears it; anything else replaces it. The latest row per story counts. */
function rate(id, rating) {
  const next = votes[id]?.rating === rating ? 'clear' : rating;
  const note = votes[id]?.note ?? '';
  if (next === 'clear') delete votes[id];
  else votes[id] = { rating: next, note, sentNote: note };
  saveVotes();
  paint(id);
  queue.add({ edition: edition.edition, story_id: id, rating: next, note: next === 'clear' ? '' : note });
}

function paint(id) {
  const v = votes[id]?.rating;
  for (const b of document.querySelectorAll(`button[data-id="${CSS.escape(id)}"]`)) {
    const on = b.dataset.rate === v;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    if (b.dataset.rate === 'miss') b.textContent = on ? 'Marked' : "Should've been in";
  }
  const input = document.querySelector(`input[data-note="${CSS.escape(id)}"]`);
  if (!input) return;
  input.parentElement.hidden = !(v === 'up' || v === 'down');
  input.value = votes[id]?.note ?? ''; // a cleared rating takes its note with it
}

// A note goes out with the story's current rating once you leave the field (Enter, a tap elsewhere,
// or the page being hidden), not while you type: one row per note, not one per pause.
function sendNote(id) {
  const v = votes[id];
  if (!v || v.note === v.sentNote) return;
  v.sentNote = v.note;
  saveVotes();
  queue.add({ edition: edition.edition, story_id: id, rating: v.rating, note: v.note });
}

$('content').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b?.dataset.rate) rate(b.dataset.id, b.dataset.rate);
  else if (b?.classList.contains('play')) toggleSpeech(b);
});
$('content').addEventListener('input', (e) => {
  const id = e.target.dataset?.note;
  if (!id || !votes[id]) return;
  votes[id].note = e.target.value;
  saveVotes(); // kept on the device until it's sent
});
$('content').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.dataset?.note) e.target.blur();
});
$('content').addEventListener('focusout', (e) => {
  if (e.target.dataset?.note) sendNote(e.target.dataset.note);
});
window.addEventListener('online', () => queue.start());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  for (const id of Object.keys(votes)) sendNote(id); // a note still being typed
  queue.flush();
});

// ---- listen (text-to-speech) ----

let playing = null;

function setPlay(btn, state) {
  btn.classList.toggle('loading', state === 'wait');
  btn.classList.toggle('playing', state === 'stop');
  btn.innerHTML = icon(state);
}

function stopSpeech() {
  speechSynthesis.cancel();
  if (playing) setPlay(playing, 'play');
  playing = null;
}

async function toggleSpeech(btn) {
  const wasThis = playing === btn;
  stopSpeech();
  if (wasThis) return;
  setPlay(btn, 'wait');
  try {
    const res = await fetch(`/api/read-article?url=${encodeURIComponent(btn.dataset.url)}`, {
      headers: { 'x-digest-key': secret() },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.text) {
      toast(body.error ?? "Couldn't read the article");
      setPlay(btn, 'play');
      return;
    }
    playing = btn;
    setPlay(btn, 'stop');
    speak(body.text, () => playing === btn && stopSpeech());
  } catch {
    toast('Network error');
    setPlay(btn, 'play');
  }
}

/** Chunks of at most maxLen, cut at a sentence end or a space where possible. */
function splitText(text, maxLen) {
  const chunks = [];
  while (text.length > maxLen) {
    let end = text.lastIndexOf('. ', maxLen);
    if (end < maxLen * 0.5) end = text.lastIndexOf(' ', maxLen);
    if (end < maxLen * 0.5) end = maxLen;
    chunks.push(text.slice(0, end + 1));
    text = text.slice(end + 1);
  }
  return text ? [...chunks, text] : chunks;
}

/** Speak in chunks: some browsers cut long utterances short. */
function speak(text, done) {
  const chunks = splitText(text, 3000);
  let i = 0;
  const next = () => {
    if (i >= chunks.length) return done();
    const u = new SpeechSynthesisUtterance(chunks[i++]);
    u.rate = 1.05;
    u.onend = next;
    u.onerror = (e) => {
      if (e.error !== 'canceled' && e.error !== 'interrupted') toast('Speech error');
      done();
    };
    speechSynthesis.speak(u);
  };
  next();
}

function toast(text) {
  const d = document.createElement('div');
  d.className = 'toast';
  d.textContent = text;
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 2400);
}

if (secret()) load();
else lock();
