/**
 * Word timing that follows the actual sound.
 *
 * Speech models time words from what they *think* they heard, and pauses are where they slip:
 * the word before a pause gets stretched across the silence (its end runs seconds late), or is
 * placed in the silence altogether, and the first word after a pause can start too early.
 * Here every word is checked against the soundtrack's loudness, 10 ms at a time:
 *  - silence at either end of a word is trimmed off (the word keeps the part that is speech);
 *  - words that landed entirely in silence move back onto the nearest speech no other word claims;
 *  - words timed only by phrase (no word timing from the engine) are spread over the speech inside
 *    the phrase instead of evenly across it, pauses included.
 * When speech can't be told apart from the background (music bed, loud room), nothing is changed.
 *
 * Pure functions with no browser APIs, so they run anywhere (and are unit-tested in Node).
 */
import type { TranscriptWord } from './types';

const RATE = 16000;
const HOP = 0.01; // seconds per analysis frame

/** A word may carry the phrase it was spread across when the engine gave no word timing. */
export interface TimedWord extends TranscriptWord {
  /** Set when the word's time was estimated by spreading a phrase evenly over its span. */
  phrase?: { id: number; start: number; end: number };
}

export interface SpeechMap {
  hop: number;
  /** 1 where the frame is speech-level sound. */
  voiced: Uint8Array;
  /** False when speech and background are too close in level to tell apart. */
  usable: boolean;
  /** For diagnostics. */
  floorDb: number;
  speechDb: number;
  thresholdDb: number;
}

/** Loudness per 10 ms frame (20 ms window) → which frames hold speech. */
export function speechMap(pcm: Float32Array, rate = RATE): SpeechMap {
  const hopN = Math.round(rate * HOP);
  const winN = hopN * 2;
  const n = Math.max(0, Math.floor((pcm.length - winN) / hopN) + 1);
  const db = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let s = 0;
    const o = k * hopN;
    for (let i = o; i < o + winN; i++) s += pcm[i] * pcm[i];
    db[k] = 10 * Math.log10(s / winN + 1e-12);
  }
  // Ignore digital silence (padding, muted stretches) when judging the room's noise floor.
  const live = Array.from(db).filter((v) => v > -100).sort((a, b) => a - b);
  const pct = (p: number) => (live.length ? live[Math.min(live.length - 1, Math.floor(live.length * p))] : -120);
  const speechDb = pct(0.95);
  const floorDb = Math.max(pct(0.1), speechDb - 60);
  const range = speechDb - floorDb;
  const thresholdDb = floorDb + Math.max(6, 0.3 * range);
  const voiced = new Uint8Array(n);
  for (let k = 0; k < n; k++) voiced[k] = db[k] > thresholdDb ? 1 : 0;
  // Close short dips inside speech (stop consonants, breaths between syllables) and drop clicks.
  fill(voiced, 0, Math.round(0.15 / HOP), 1);
  fill(voiced, 1, Math.round(0.05 / HOP), 0);
  return { hop: HOP, voiced, usable: live.length > 50 && range >= 12, floorDb, speechDb, thresholdDb };
}

/** Replace runs of `value` shorter than `maxLen` frames (that have the other value on both sides) with `to`. */
function fill(a: Uint8Array, value: number, maxLen: number, to: number) {
  let i = 0;
  while (i < a.length) {
    if (a[i] !== value) {
      i++;
      continue;
    }
    let j = i;
    while (j < a.length && a[j] === value) j++;
    if (i > 0 && j < a.length && j - i < maxLen) a.fill(to, i, j);
    i = j;
  }
}

const TRIM = 0.25; // silence at a word's edge longer than this is not part of the word
const PAD_END = 0.08; // keep a little decay after the last loud frame
const PAD_START = 0.03;
const MAX_SHIFT = 5; // never move a word further than this

/** About how long a word of this many letters takes to say. */
function typicalLength(text: string): number {
  const letters = text.replace(/[^\p{L}\p{N}]/gu, '').length || 1;
  return Math.min(1.2, Math.max(0.18, 0.07 * letters + 0.08));
}

class Frames {
  private m: SpeechMap;
  constructor(m: SpeechMap) {
    this.m = m;
  }
  idx(t: number) {
    return Math.max(0, Math.min(this.m.voiced.length, Math.floor(t / this.m.hop)));
  }
  time(i: number) {
    return i * this.m.hop;
  }
  voicedCount(a: number, b: number) {
    let c = 0;
    for (let i = this.idx(a); i < this.idx(b); i++) c += this.m.voiced[i];
    return c;
  }
  /** First voiced frame in [a, b), as a time, or null. */
  firstVoiced(a: number, b: number): number | null {
    for (let i = this.idx(a); i < this.idx(b); i++) if (this.m.voiced[i]) return this.time(i);
    return null;
  }
  /** End time of the last voiced frame in [a, b), or null. */
  lastVoicedEnd(a: number, b: number): number | null {
    for (let i = this.idx(b) - 1; i >= this.idx(a); i--) if (this.m.voiced[i]) return this.time(i + 1);
    return null;
  }
  /** Seconds of speech in [a, b) and a map from "speech time" back to real time. */
  speechTimeline(a: number, b: number): { total: number; at: (s: number) => number } {
    const i0 = this.idx(a);
    const i1 = this.idx(b);
    const cum: number[] = [0];
    for (let i = i0; i < i1; i++) cum.push(cum[cum.length - 1] + this.m.voiced[i]);
    const total = cum[cum.length - 1] * this.m.hop;
    const at = (s: number) => {
      const target = s / this.m.hop;
      let lo = 0;
      let hi = cum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] < target) lo = mid + 1;
        else hi = mid;
      }
      return this.time(i0 + lo);
    };
    return { total, at };
  }
}

/**
 * Snap word times to where the speech actually is. Returns new word objects, in time order.
 * `duration` bounds the timeline (media length).
 */
export function refineWordTiming<T extends TimedWord>(input: T[], map: SpeechMap | null, duration?: number): T[] {
  const sorted = input.map((w) => ({ ...w })).sort((a, b) => a.start - b.start);
  if (!map || !map.usable || !sorted.length) return sorted;
  // A token that is only punctuation belongs to the word before it (it has no sound of its own).
  const words: T[] = [];
  for (const w of sorted) {
    const prev = words[words.length - 1];
    if (prev && !/[\p{L}\p{N}]/u.test(w.text)) prev.text = prev.text.replace(/\s+$/, '') + w.text.trim();
    else words.push(w);
  }
  const F = new Frames(map);
  const end = duration ?? map.voiced.length * map.hop;

  // 1) Phrase-timed words: spread each phrase's words over the speech inside it, not over its pauses.
  for (let i = 0; i < words.length; ) {
    const p = words[i].phrase;
    if (!p) {
      i++;
      continue;
    }
    let j = i;
    while (j < words.length && words[j].phrase?.id === p.id) j++;
    const tl = F.speechTimeline(p.start, p.end);
    if (tl.total >= 0.2 && tl.total >= (p.end - p.start) * 0.15) {
      const weights = words.slice(i, j).map((w) => w.text.length + 1);
      const sum = weights.reduce((a, b) => a + b, 0);
      let acc = 0;
      for (let k = i; k < j; k++) {
        const s0 = (acc / sum) * tl.total;
        acc += weights[k - i];
        const s1 = (acc / sum) * tl.total;
        words[k].start = tl.at(s0);
        words[k].end = Math.max(words[k].start + 0.05, tl.at(s1) + (k === j - 1 ? PAD_END : 0));
      }
    }
    i = j;
  }

  // 2) Trim silence off the edges of words that contain speech.
  const silent: boolean[] = words.map(() => false);
  words.forEach((w, i) => {
    const len = w.end - w.start;
    const inside = F.voicedCount(w.start, w.end) * map.hop;
    if (inside < Math.min(0.04, len * 0.25)) {
      silent[i] = true;
      return;
    }
    const lastEnd = F.lastVoicedEnd(w.start, w.end);
    if (lastEnd !== null && w.end - lastEnd > TRIM) w.end = Math.min(w.end, lastEnd + PAD_END);
    const first = F.firstVoiced(w.start, w.end);
    if (first !== null && first - w.start > TRIM) w.start = Math.max(w.start, first - PAD_START);
  });

  // 3) Words that landed in silence: move each run of them onto the nearest unclaimed speech.
  for (let i = 0; i < words.length; ) {
    if (!silent[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < words.length && silent[j]) j++;
    const group = words.slice(i, j);
    const left = i > 0 ? words[i - 1].end : 0;
    const right = j < words.length ? words[j].start : end;
    const gStart = group[0].start;
    const gEnd = Math.max(...group.map((w) => w.end));
    const need = group.reduce((a, w) => a + typicalLength(w.text), 0);
    let from: number | null = null;
    let to: number | null = null;
    // Speech just before the run that no earlier word covers (the classic "last word before a pause").
    const backFrom = Math.max(left, gStart - MAX_SHIFT);
    const backEnd = F.lastVoicedEnd(backFrom, gStart);
    // (A sliver of sound right after the previous word is its own tail, not a missing word.)
    if (backEnd !== null && F.voicedCount(backFrom, backEnd) * map.hop >= 0.08) {
      const backStart = F.firstVoiced(backFrom, backEnd) ?? left;
      to = Math.min(gStart, backEnd + PAD_END);
      from = Math.max(left, backStart - PAD_START, to - need * 1.25);
    } else {
      // Otherwise speech just after it (a word placed in the pause before it was said).
      const fwd = F.firstVoiced(gEnd, Math.min(right, gEnd + MAX_SHIFT));
      if (fwd !== null) {
        const fwdEnd = F.lastVoicedEnd(fwd, Math.min(right, fwd + need * 1.5)) ?? fwd + need;
        from = Math.max(gEnd, fwd - PAD_START);
        to = Math.min(right, Math.max(fwdEnd + PAD_END, from + 0.1 * group.length));
      }
    }
    if (from !== null && to !== null && to - from >= 0.05 * group.length) {
      const weights = group.map((w) => typicalLength(w.text));
      const sum = weights.reduce((a, b) => a + b, 0);
      let t = from;
      group.forEach((w, k) => {
        const len = ((to! - from!) * weights[k]) / sum;
        w.start = t;
        w.end = t + len;
        t += len;
      });
    }
    i = j;
  }

  // Keep the order strict and every word on the timeline.
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (i > 0) w.start = Math.max(w.start, words[i - 1].start + 0.01);
    w.end = Math.min(Math.max(w.end, w.start + 0.05), Math.max(end, w.start + 0.05));
  }
  return words;
}
