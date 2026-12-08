// Word-timing tests on synthetic speech: voiced "syllables" over room tone, with real pauses.
// Run with `npm test` (Node's built-in test runner, TypeScript types stripped).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refineWordTiming, speechMap, type TimedWord } from '../src/lib/timing.ts';
import { normalizeWords } from '../src/lib/segment.ts';

const RATE = 16000;

/** Seeded noise so every run hears the same room. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  };
}

/** A clip with room tone and a voiced burst (harmonics + syllable rhythm) for every spoken word. */
function clip(seconds: number, words: [string, number, number][], noise = 0.002, seed = 7): Float32Array {
  const pcm = new Float32Array(Math.round(seconds * RATE));
  const r = rng(seed);
  for (let i = 0; i < pcm.length; i++) pcm[i] = noise * 2 * r();
  for (const [, s, e] of words) {
    const a = Math.round(s * RATE);
    const b = Math.round(e * RATE);
    for (let i = a; i < b; i++) {
      const t = (i - a) / RATE;
      const left = (b - i) / RATE;
      const env = Math.min(1, t / 0.02, left / 0.04) * (0.65 + 0.35 * Math.cos(2 * Math.PI * 4 * t));
      let v = 0;
      for (let k = 1; k <= 8; k++) v += Math.sin(2 * Math.PI * 140 * k * (i / RATE)) / k;
      pcm[i] += 0.1 * env * v;
    }
  }
  return pcm;
}

// Two sentences with a 3-second pause between them, then silence to the end of the clip.
const TRUTH: [string, number, number][] = [
  ['We', 0.5, 0.7],
  ['make', 0.75, 1.05],
  ['the', 1.1, 1.22],
  ['sauce', 1.27, 1.7],
  ['today.', 1.75, 2.3],
  ['Fresh', 5.3, 5.65],
  ['basil', 5.7, 6.1],
  ['and', 6.15, 6.3],
  ['garlic.', 6.35, 6.9],
];
const pcm = clip(9, TRUTH);
const map = speechMap(pcm);
const words = (over: Record<string, [number, number]> = {}): TimedWord[] =>
  TRUTH.map(([text, start, end]) => ({ text, start: over[text]?.[0] ?? start, end: over[text]?.[1] ?? end }));
const find = (ws: TimedWord[], text: string) => ws.find((w) => w.text === text)!;
const near = (got: number, want: number, tol: number, what: string) =>
  assert.ok(Math.abs(got - want) <= tol, `${what}: got ${got.toFixed(3)} s, expected ${want} ± ${tol}`);

test('speech map hears speech and pauses', () => {
  assert.ok(map.usable, 'clean speech over room tone is usable');
  const at = (t: number) => map.voiced[Math.floor(t / map.hop)];
  assert.equal(at(1.5), 1);
  assert.equal(at(3.5), 0); // the pause
  assert.equal(at(8.5), 0); // trailing silence
});

test('correct timing is left alone', () => {
  const out = refineWordTiming(words(), map, 9);
  for (const [text, s, e] of TRUTH) {
    near(find(out, text).start, s, 0.02, `${text} start`);
    near(find(out, text).end, e, 0.02, `${text} end`);
  }
});

test('last word stretched across a pause: end is pulled back, start stays', () => {
  const out = refineWordTiming(words({ 'today.': [1.75, 5.2] }), map, 9);
  near(find(out, 'today.').start, 1.75, 0.01, 'start');
  near(find(out, 'today.').end, 2.3, 0.12, 'end');
});

test('last word placed seconds late in the silence: moved back onto its speech', () => {
  const out = refineWordTiming(words({ 'today.': [4.6, 5.1] }), map, 9);
  near(find(out, 'today.').start, 1.75, 0.15, 'start');
  near(find(out, 'today.').end, 2.3, 0.12, 'end');
});

test('two last words placed late: both moved back, in order', () => {
  const out = refineWordTiming(words({ sauce: [4.2, 4.6], 'today.': [4.6, 5.1] }), map, 9);
  near(find(out, 'sauce').start, 1.27, 0.15, 'sauce start');
  near(find(out, 'today.').end, 2.3, 0.12, 'today end');
  assert.ok(find(out, 'sauce').end <= find(out, 'today.').start + 1e-9);
});

test('first word after a pause starting early: start moves to the speech', () => {
  const out = refineWordTiming(words({ Fresh: [3.9, 5.65] }), map, 9);
  near(find(out, 'Fresh').start, 5.3, 0.05, 'start');
  near(find(out, 'Fresh').end, 5.65, 0.01, 'end');
});

test('phrase-only timing is spread over the speech, not the pause', () => {
  // An engine with only phrase timing: sentence one reported as 0.4–5.2 s, words spread evenly.
  const phrase = { id: 1, start: 0.4, end: 5.2 };
  const first = TRUTH.slice(0, 5);
  const step = (phrase.end - phrase.start) / first.length;
  const input: TimedWord[] = [
    ...first.map(([text], k) => ({ text, start: phrase.start + k * step, end: phrase.start + (k + 1) * step, phrase })),
    ...words().slice(5),
  ];
  const out = refineWordTiming(input, map, 9);
  near(find(out, 'today.').end, 2.3, 0.15, 'last word end');
  for (const [text, s] of first) near(find(out, text).start, s, 0.3, `${text} start`);
});

test('no changes when speech and background are the same level', () => {
  const loud = clip(9, TRUTH, 0.12);
  const m = speechMap(loud);
  assert.equal(m.usable, false);
  const input = words({ 'today.': [4.6, 5.1] });
  assert.deepEqual(
    refineWordTiming(input, m, 9).map((w) => [w.start, w.end]),
    input.map((w) => [w.start, w.end]),
  );
});

test('punctuation-only tokens join the word before them', () => {
  const out = refineWordTiming([...words().slice(0, 4), { text: 'today', start: 1.75, end: 2.3 }, { text: '.', start: 2.3, end: 2.31 }], map, 9);
  assert.equal(out.at(-1)!.text, 'today.');
});

test('without audio, a word stretched before a pause keeps its start (it is the end that ran late)', () => {
  const out = normalizeWords([
    { text: 'the', start: 1.1, end: 1.22 },
    { text: 'sauce', start: 1.27, end: 1.7 },
    { text: 'today.', start: 1.75, end: 5.2 },
    { text: 'Fresh', start: 5.3, end: 5.65 },
  ]);
  near(out[2].start, 1.75, 1e-9, 'start');
  assert.ok(out[2].end < 2.6, `end trimmed (got ${out[2].end})`);
});

test('without audio, a word stretched after a pause keeps its end', () => {
  const out = normalizeWords([
    { text: 'today.', start: 1.75, end: 2.3 },
    { text: 'Fresh', start: 3.0, end: 5.65 },
    { text: 'basil', start: 5.7, end: 6.1 },
  ]);
  near(out[1].end, 5.65, 1e-9, 'end');
  assert.ok(out[1].start > 4.5, `start trimmed (got ${out[1].start})`);
});
