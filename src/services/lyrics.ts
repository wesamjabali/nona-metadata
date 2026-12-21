import { execFile } from "child_process";
import { promises as fs } from "fs";
import { apiKey, llmBaseUrl, modelName } from "../config/constants.js";
import { musicSimilarity } from "../utils/musicMatching.js";
import { getLyricsFilePath } from "../utils/file.js";

/**
 * Lyrics fetching backed by LRCLIB (https://lrclib.net) with a Genius fallback.
 *
 * LRCLIB is a free, key-less service that returns time-synced (`.lrc`) lyrics
 * in their original script, so English and Arabic tracks are both matched
 * natively. The hard part is not availability but *finding* the entry: the
 * library files a track under the spelling the LLM chose ("جانا الهوا",
 * "Fairouz", "Om Kolthoum") while LRCLIB often stores the other script
 * ("Gana El Hawa", "Fairuz", "Umm Kulthum"). The resolver therefore probes:
 *
 * 1. Exact signature lookup (`/api/get`) with artist, title, album, duration.
 * 2. Same lookup without the duration (LRCLIB enforces a tight +/-2s window).
 * 3. Structured search on artist + track.
 * 4. Free-text searches on artist+title, title alone, artist alone.
 * 5. Transliterated variants of an Arabic title/artist (with the definite
 *    article split off: "الهوا" -> "al hawa").
 * 6. Canonical titles from iTunes / Deezer (they romanise Arabic classics the
 *    way lyrics databases spell them: "Ya Tair El Werwar", "Amal Hayati").
 *
 * Every candidate is scored with the cross-script `musicSimilarity` helper and
 * only accepted above a floor that requires BOTH the title and the artist to
 * agree, so a same-named song by another artist cannot slip in.
 *
 * API notes (https://lrclib.net/docs):
 * - A descriptive `User-Agent` header is required.
 * - Requests must be sequential with a short delay (200-500ms) between them.
 * - `429` responses include a `Retry-After` header which MUST be honored.
 */

const LRCLIB_BASE_URL = "https://lrclib.net/api";
const USER_AGENT =
  "nona-metadata v1.0.0 (https://github.com/wesamjabali/nona-metadata)";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** Polite delay between sequential LRCLIB requests (docs recommend 200-500ms). */
const REQUEST_DELAY_MS = 1000;

/** Upper bound for how long we will block on a `Retry-After` hint. */
const MAX_RETRY_AFTER_MS = 15000;

/** LRCLIB only accepts a `duration` between 1 and 3600 seconds. */
const MIN_DURATION_SECONDS = 1;
const MAX_DURATION_SECONDS = 3600;

export interface LyricsRecord {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string | null;
  duration: number | null;
  instrumental: boolean;
  plainLyrics: string | null;
  syncedLyrics: string | null;
  source?: "lrclib" | "genius";
}

export interface LyricsMeta {
  artist: string;
  title: string;
  album: string | null;
  /** Duration of the audio file itself, preferred for the `[length:]` header. */
  duration?: number | null;
}

/** Serializes all outgoing LRCLIB requests so we never fire them in parallel. */
let requestChain: Promise<unknown> = Promise.resolve();
let lastRequestTime = 0;
/** When LRCLIB answers 429, all requests wait until this timestamp. */
let cooldownUntil = 0;

/**
 * Runs `task` after every previously queued LRCLIB task has settled, then
 * enforces the minimum spacing between requests.
 */
function schedule<T>(task: () => Promise<T>): Promise<T> {
  const result = requestChain.then(async () => {
    const now = Date.now();
    const cooldownWait = Math.max(0, cooldownUntil - now);
    if (cooldownWait > 0) {
      await new Promise((resolve) => setTimeout(resolve, cooldownWait));
    }
    const elapsed = Date.now() - lastRequestTime;
    if (elapsed < REQUEST_DELAY_MS) {
      await new Promise((resolve) =>
        setTimeout(resolve, REQUEST_DELAY_MS - elapsed),
      );
    }
    try {
      return await task();
    } finally {
      lastRequestTime = Date.now();
    }
  });

  // Keep the chain alive even when a task rejects.
  requestChain = result.catch(() => undefined);
  return result;
}

/**
 * Performs a throttled GET against LRCLIB, honoring `Retry-After` on 429s.
 * @param path API path including the query string, e.g. `/get?track_name=...`
 * @returns The parsed JSON body, or null when the track was not found.
 */
async function lrclibGet<T>(path: string): Promise<T | null> {
  return schedule(async () => {
    const url = `${LRCLIB_BASE_URL}${path}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT },
      });

      if (response.status === 404) {
        return null;
      }

      if (response.status === 429) {
        const retryAfterSeconds = Number(response.headers.get("Retry-After"));
        const waitMs = Math.min(
          Math.max(
            Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
              ? retryAfterSeconds * 1000
              : 3000,
            5000 * (attempt + 1),
          ),
          MAX_RETRY_AFTER_MS,
        );
        cooldownUntil = Date.now() + waitMs;
        console.warn(
          `LRCLIB rate limited, cooling down ${waitMs}ms before retrying...`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      if (!response.ok) {
        console.warn(
          `LRCLIB request failed (${response.status} ${response.statusText}): ${url}`,
        );
        return null;
      }

      return (await response.json()) as T;
    }

    console.warn(`LRCLIB still rate limited, giving up on: ${url}`);
    return null;
  });
}

/**
 * Builds a query string, omitting absent/placeholder values.
 * @param params The key/value pairs to serialize.
 * @returns An encoded query string (without the leading `?`).
 */
function buildQuery(
  params: Record<string, string | number | undefined>,
): string {
  const search = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    search.set(key, String(value));
  }

  return search.toString();
}

/**
 * Returns the duration only when it is usable by LRCLIB.
 * @param duration The track duration in seconds.
 * @returns A whole number of seconds, or undefined when out of range.
 */
function usableDuration(
  duration: number | null | undefined,
): number | undefined {
  if (!duration || Number.isNaN(duration)) {
    return undefined;
  }

  const rounded = Math.round(duration);
  if (rounded < MIN_DURATION_SECONDS || rounded > MAX_DURATION_SECONDS) {
    return undefined;
  }

  return rounded;
}

// ---------------------------------------------------------------------------
// Cross-script transliteration (Arabic -> Latin search spellings)
// ---------------------------------------------------------------------------

const ARABIC_LATIN: Record<string, string> = {
  "ا": "a", "أ": "a", "إ": "i", "آ": "a", "ٱ": "a", "ب": "b", "ت": "t",
  "ث": "th", "ج": "g", "ح": "h", "خ": "kh", "د": "d", "ذ": "dh", "ر": "r",
  "ز": "z", "س": "s", "ش": "sh", "ص": "s", "ض": "d", "ط": "t", "ظ": "z",
  "ع": "a", "غ": "gh", "ف": "f", "ق": "k", "ك": "k", "ل": "l", "م": "m",
  "ن": "n", "ه": "h", "و": "u", "ي": "i", "ى": "a", "ة": "a", "ء": "",
  "ئ": "", "ؤ": "", "پ": "p", "چ": "ch", "ژ": "j", "گ": "g",
  // Harakat (diacritics)
  "َ": "a", "ُ": "u", "ِ": "i", "ً": "an", "ٌ": "un", "ٍ": "in",
  "ْ": "", "ّ": "", "ـ": "",
};

/**
 * Transliterates one Arabic word to a Latin search spelling. The definite
 * article is split into its own word ("الهوا" -> "al hawa") because the
 * databases romanise it as both one word and two.
 */
function transliterateWord(word: string): string {
  if (word.length > 3 && word.startsWith("ال")) {
    const rest = [...word.slice(2)]
      .map((ch) => ARABIC_LATIN[ch] ?? ch)
      .join("");
    return `al ${rest}`;
  }
  return [...word].map((ch) => ARABIC_LATIN[ch] ?? ch).join("");
}

/**
 * Converts Arabic script in a title/artist to a Latin search spelling.
 * Latin input passes through untouched.
 */
export function transliterateForSearch(value: string): string {
  if (!/[\u0600-\u06ff]/.test(value || "")) {
    return value;
  }
  // Tanween fath on an alif ("اً") is "an", not "a" + "an".
  const pre = (value || "").replace(/\u0627\u064b/g, "\u064b");
  return pre
    .split(/\s+/)
    .map(transliterateWord)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Canonical title lookup (iTunes / Deezer) — romanised spellings of classics
// ---------------------------------------------------------------------------

interface CanonicalTitle {
  artist: string;
  title: string;
}

let lastCanonicalLookup = 0;

async function fetchJson(url: string, userAgent: string = USER_AGENT): Promise<any | null> {
  const elapsed = Date.now() - lastCanonicalLookup;
  if (elapsed < 350) {
    await new Promise((resolve) => setTimeout(resolve, 350 - elapsed));
  }
  lastCanonicalLookup = Date.now();
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": userAgent },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Asks iTunes and Deezer how they title the same track. For Arabic classics
 * the stores romanise the title, which is exactly the spelling LRCLIB indexes.
 */
async function lookupCanonicalTitles(
  artist: string,
  title: string,
): Promise<string[]> {
  const term = `${artist} ${title}`;
  const found: string[] = [];

  const [itunes, deezer] = await Promise.all([
    fetchJson(
      `https://itunes.apple.com/search?${buildQuery({
        term,
        entity: "song",
        limit: "6",
        country: "us",
      })}`,
    ),
    fetchJson(
      `https://api.deezer.com/search/track?${buildQuery({ q: term, limit: "6" })}`,
    ),
  ]);

  for (const row of itunes?.results || []) {
    if (
      row?.trackName &&
      musicSimilarity(row.artistName || "", artist) >= 0.6
    ) {
      found.push(row.trackName);
    }
  }
  for (const row of deezer?.data || []) {
    if (
      row?.title &&
      musicSimilarity(row.artist?.name || "", artist) >= 0.6
    ) {
      found.push(row.title);
    }
  }

  return [...new Set(found)].slice(0, 4);
}

// ---------------------------------------------------------------------------
// Candidate scoring and acceptance
// ---------------------------------------------------------------------------

/**
 * A candidate is usable when it carries synced lyrics, plain lyrics, or is
 * flagged instrumental by the provider.
 */
function hasLyrics(candidate: LyricsRecord): boolean {
  return (
    (candidate.syncedLyrics?.trim() ?? "") !== "" ||
    (candidate.plainLyrics?.trim() ?? "") !== "" ||
    candidate.instrumental === true
  );
}

/**
 * Scores a candidate against the requested track. Title and artist must both
 * agree; duration proximity and synced lyrics break ties.
 */
function scoreCandidate(
  candidate: LyricsRecord,
  meta: LyricsMeta,
  duration: number | undefined,
): number {
  const titleSim = musicSimilarity(candidate.trackName || "", meta.title);
  const artistSim = musicSimilarity(candidate.artistName || "", meta.artist);

  let score = titleSim * 2 + artistSim;

  if (meta.album && meta.album !== "Unknown Album" && candidate.albumName) {
    score += musicSimilarity(candidate.albumName, meta.album) * 0.3;
  }

  if (duration && candidate.duration) {
    const delta = Math.abs(candidate.duration - duration);
    if (delta <= 3) {
      score += 1.5;
    } else if (delta <= 8) {
      score += 0.6;
    } else if (delta > 30) {
      score -= 0.8;
    }
  }

  if (candidate.syncedLyrics?.trim()) {
    score += 1.2;
  } else if (candidate.plainLyrics?.trim()) {
    score += 0.5;
  }
  if (candidate.instrumental) {
    score += 0.3;
  }

  return score;
}

/**
 * Acceptance floor: requires title AND artist agreement (cross-script), or a
 * near-exact title with a plausible artist, or a very strong artist match with
 * a clearly overlapping title. A close duration match loosens the title floor
 * slightly.
 */
function isAcceptable(
  candidate: LyricsRecord,
  meta: LyricsMeta,
  duration: number | undefined,
): boolean {
  if (!hasLyrics(candidate)) return false;

  const titleSim = musicSimilarity(candidate.trackName || "", meta.title);
  const artistSim = musicSimilarity(candidate.artistName || "", meta.artist);

  if (titleSim >= 0.72 && artistSim >= 0.55) return true;
  if (titleSim >= 0.92 && artistSim >= 0.4) return true;
  if (artistSim >= 0.8 && titleSim >= 0.6) return true;

  if (duration && candidate.duration) {
    const delta = Math.abs(candidate.duration - duration);
    if (delta <= 3 && titleSim >= 0.5 && artistSim >= 0.65) return true;
  }

  // Instrumental releases often carry a slightly different title spelling.
  if (candidate.instrumental && titleSim >= 0.75 && artistSim >= 0.5) {
    return true;
  }

  return false;
}

/** Keeps the best-scoring acceptable candidate from a candidate pool. */
function pickBestCandidate(
  candidates: LyricsRecord[],
  meta: LyricsMeta,
  duration: number | undefined,
): LyricsRecord | null {
  let best: LyricsRecord | null = null;
  let bestScore = -Infinity;

  for (const candidate of candidates) {
    if (!isAcceptable(candidate, meta, duration)) continue;
    const score = scoreCandidate(candidate, meta, duration);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  return best;
}

/**
 * Runs curl and returns the body. Used for Genius: bun's fetch fingerprint is
 * answered with a 403 there while a plain curl request gets the page.
 */
function curlGet(url: string, timeoutSeconds = 20): Promise<string> {
  return curlGetDetailed(url, timeoutSeconds).then((r) => r.body);
}

function curlGetDetailed(
  url: string,
  timeoutSeconds = 20,
): Promise<{ body: string; code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "curl",
      [
        "-sL",
        "--max-time",
        String(timeoutSeconds),
        "-A",
        BROWSER_UA,
        "-H",
        "Accept-Language: en-US,en;q=0.9",
        url,
      ],
      { maxBuffer: 20 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? Number((error as any).code) || -1 : 0;
        resolve({ body: error ? "" : stdout, code, stderr: stderr || "" });
      },
    );
  });
}

/**
 * Fetches a URL with the system Python's urllib. Some origins (Genius behind
 * Cloudflare) answer Alpine curl and bun fetch with an HTML challenge but
 * serve Python's TLS fingerprint normally. Output is raw bytes to stdout.
 */
function pythonGet(url: string, timeoutSeconds = 20): Promise<string> {
  const script = `
import sys, urllib.request
req = urllib.request.Request(sys.argv[1], headers={
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
})
with urllib.request.urlopen(req, timeout=${timeoutSeconds}) as r:
  sys.stdout.buffer.write(r.read())
`;
  return new Promise((resolve) => {
    execFile(
      "python3",
      ["-c", script, url],
      { maxBuffer: 20 * 1024 * 1024, timeout: timeoutSeconds * 1000 + 2000 },
      (error, stdout) => resolve(error ? "" : String(stdout)),
    );
  });
}

/** Diagnostic helper for the Genius lookup (used by the diag endpoint). */
export async function diagnoseGenius(artist: string, title: string) {
  const searchUrl = `https://genius.com/api/search/multi?${buildQuery({
    q: `${artist} ${title}`,
  })}`;
  const search = await curlGetDetailed(searchUrl, 15);
  const pyBody = await pythonGet(searchUrl, 15);
  const fetchResult = await fetch(searchUrl, {
    headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  }).then(
    async (r) => ({ status: r.status, len: (await r.text()).length }),
    (e) => ({ status: 0, len: 0, error: String(e).slice(0, 200) }),
  );
  return {
    searchUrl,
    curl: { code: search.code, bodyLen: search.body.length, bodyHead: search.body.slice(0, 120), stderr: search.stderr.slice(0, 300) },
    python: { bodyLen: pyBody.length, bodyHead: pyBody.slice(0, 160) },
    bunFetch: fetchResult,
  };
}

// ---------------------------------------------------------------------------
// LLM romanization ("أغداً ألقاك" -> "Aghadan Alqak")
// ---------------------------------------------------------------------------

const romanizationCache = new Map<
  string,
  { artistLatin: string; titleLatin: string; artistArabic: string; titleArabic: string }
>();

/**
 * Asks the configured metadata model how music databases spell an artist/
 * title in Latin script and in Arabic script. The model is used ONLY for
 * search keys — the lyrics themselves always come from a lyrics provider.
 */
async function romanizeWithLlm(
  artist: string,
  title: string,
): Promise<{ artistLatin: string; titleLatin: string; artistArabic: string; titleArabic: string } | null> {
  const cacheKey = `${artist}|${title}`;
  if (romanizationCache.has(cacheKey)) {
    return romanizationCache.get(cacheKey)!;
  }

  try {
    const response = await fetch(`${llmBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: modelName.replace(/:online$/, ""),
        messages: [
          {
            role: "system",
            content:
              "You normalize song titles for lyrics databases (LRCLIB, Genius, Apple Music). Given an artist and title in any script, reply with only JSON: {\"artist_latin\":\"...\",\"title_latin\":\"...\",\"artist_arabic\":\"...\",\"title_arabic\":\"...\"}. Use the standard Latin transliteration and the standard Arabic spelling; use an empty string when unknown or not applicable.",
          },
          {
            role: "user",
            content: `Artist: ${artist}\nTitle: ${title}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return null;
    const data: any = await response.json();
    const content: string = data?.choices?.[0]?.message?.content || "";
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]);
    const result = {
      artistLatin: String(parsed.artist_latin || "").trim(),
      titleLatin: String(parsed.title_latin || "").trim(),
      artistArabic: String(parsed.artist_arabic || "").trim(),
      titleArabic: String(parsed.title_arabic || "").trim(),
    };
    if (!result.titleLatin && !result.titleArabic) return null;
    romanizationCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

const instrumentalCache = new Map<string, boolean>();

/**
 * Last resort for tracks no lyrics database has: ask the configured model
 * whether the track is an instrumental recording (no sung lyrics). Only a
 * confident "true" is accepted, and it is written as an explicit
 * "♪ Instrumental ♪" marker rather than leaving the song lyric-less.
 */
async function detectInstrumentalWithLlm(
  artist: string,
  title: string,
  album: string | null,
): Promise<boolean> {
  const key = `${artist}|${title}`;
  if (instrumentalCache.has(key)) return instrumentalCache.get(key)!;

  try {
    const response = await fetch(`${llmBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: modelName.replace(/:online$/, ""),
        messages: [
          {
            role: "system",
            content:
              'Decide whether a track is an instrumental recording with NO sung lyrics (classical, ambient, oud/instrumental pieces, noise/ASMR, etc.). Be conservative: if there is any chance it has vocals, answer false. Reply with only JSON: {"instrumental": true|false, "confidence": 0.0-1.0}.',
          },
          {
            role: "user",
            content: `Artist: ${artist}\nTitle: ${title}${album && album !== "Unknown Album" ? `\nAlbum: ${album}` : ""}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return false;
    const data: any = await response.json();
    const content: string = data?.choices?.[0]?.message?.content || "";
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return false;
    const parsed = JSON.parse(match[0]);
    const isInstrumental =
      parsed.instrumental === true && Number(parsed.confidence ?? 0) >= 0.8;
    instrumentalCache.set(key, isInstrumental);
    return isInstrumental;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Genius fallback (plain-text lyrics)
// ---------------------------------------------------------------------------

/**
 * Extracts lyric text from a Genius song page.
 *
 * Genius nests its `data-lyrics-container` markup, so a naive regex cuts the
 * lyrics off at the first inner closing tag. This walks the container with
 * balanced `<div>` counting, drops the "N Contributors … Lyrics" header block
 * (`data-exclude-from-selection`), converts `<br>` to newlines and strips tags.
 */
export function extractGeniusLyrics(html: string): string {
  const blocks: string[] = [];
  let searchFrom = 0;

  while (true) {
    const start = html.indexOf('data-lyrics-container="true"', searchFrom);
    if (start === -1) break;
    const openTagStart = html.lastIndexOf("<div", start);
    if (openTagStart === -1) break;

    let depth = 0;
    let pos = openTagStart;
    let end = -1;
    while (pos < html.length) {
      const nextOpen = html.indexOf("<div", pos);
      const nextClose = html.indexOf("</div>", pos);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++;
        pos = nextOpen + 4;
      } else {
        depth--;
        pos = nextClose + 6;
        if (depth === 0) {
          end = pos;
          break;
        }
      }
    }
    if (end === -1) break;

    blocks.push(html.slice(openTagStart, end));
    searchFrom = end;
  }

  if (blocks.length === 0) return "";

  let combined = blocks.join("<br>");
  // Remove the contributor header block (balanced divs).
  combined = stripDivsByAttribute(combined, "data-exclude-from-selection");
  combined = combined
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  combined = decodeHtmlEntities(combined);
  return combined
    .split("\n")
    .map((line) => line.replace(/\s+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripDivsByAttribute(html: string, attribute: string): string {
  let result = html;
  while (true) {
    const idx = result.indexOf(attribute);
    if (idx === -1) break;
    const openTagStart = result.lastIndexOf("<div", idx);
    if (openTagStart === -1) break;
    let depth = 0;
    let pos = openTagStart;
    let end = -1;
    while (pos < result.length) {
      const nextOpen = result.indexOf("<div", pos);
      const nextClose = result.indexOf("</div>", pos);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++;
        pos = nextOpen + 4;
      } else {
        depth--;
        pos = nextClose + 6;
        if (depth === 0) {
          end = pos;
          break;
        }
      }
    }
    if (end === -1) break;
    result = result.slice(0, openTagStart) + result.slice(end);
  }
  return result;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)));
}

async function fetchGeniusLyrics(
  artist: string,
  title: string,
): Promise<string | null> {
  const searchUrl = `https://genius.com/api/search/multi?${buildQuery({
    q: `${artist} ${title}`,
  })}`;
  // Python's urllib gets through Cloudflare where Alpine curl and bun fetch
  // only receive an HTML challenge page; keep curl as a secondary attempt.
  let searchBody = await pythonGet(searchUrl, 15);
  if (!searchBody.trim().startsWith("{")) {
    searchBody = await curlGet(searchUrl, 15);
  }
  if (!searchBody) return null;
  let searchData: any;
  try {
    searchData = JSON.parse(searchBody);
  } catch {
    return null;
  }

  const hits: any[] = [];
  for (const section of searchData?.response?.sections || []) {
    if (section?.type !== "song") continue;
    for (const hit of section.hits || []) {
      if (hit?.result) hits.push(hit.result);
    }
  }

  const matched = hits.find((hit) => {
    const titleSim = musicSimilarity(hit.title || "", title);
    const artistSim = musicSimilarity(
      hit.primary_artist?.name || "",
      artist,
    );
    return titleSim >= 0.68 && artistSim >= 0.55;
  });

  if (!matched?.url) return null;

  let html = await pythonGet(matched.url, 20);
  if (html.length < 200) {
    html = await curlGet(matched.url, 20);
  }
  if (!html) return null;
  const lyrics = extractGeniusLyrics(html);
  return lyrics.length > 20 ? lyrics : null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetches lyrics for a track from LRCLIB (with a Genius fallback).
 *
 * Strategy (first accepted winner after scoring the pooled candidates):
 * 1. Exact signature lookup (`/api/get`) with artist, title, album, duration.
 * 2. Same lookup without the duration (LRCLIB enforces a tight +/-2s window).
 * 3. Structured search on artist + track.
 * 4. Free-text / title-only / artist-only searches plus transliterated and
 *    store-canonical title variants (see file header).
 * 5. Genius (plain text) when LRCLIB has no acceptable match.
 *
 * @param artist The track artist.
 * @param title The track title.
 * @param album The album name, if known.
 * @param duration The track duration in seconds, if known.
 * @returns The matching lyrics record, or null when no lyrics were found.
 */
export async function fetchLyrics(
  artist: string,
  title: string,
  album: string | null,
  duration: number | null,
): Promise<LyricsRecord | null> {
  if (!artist?.trim() || !title?.trim()) {
    return null;
  }

  const meta: LyricsMeta = { artist, title, album };
  const albumParam = album && album !== "Unknown Album" ? album : undefined;
  const durationParam = usableDuration(duration);

  const exact = await lrclibGet<LyricsRecord>(
    `/get?${buildQuery({
      artist_name: artist,
      track_name: title,
      album_name: albumParam,
      duration: durationParam,
    })}`,
  );

  if (exact && hasLyrics(exact)) {
    return { ...exact, source: "lrclib" };
  }

  if (durationParam !== undefined) {
    const withoutDuration = await lrclibGet<LyricsRecord>(
      `/get?${buildQuery({
        artist_name: artist,
        track_name: title,
        album_name: albumParam,
      })}`,
    );

    if (withoutDuration && hasLyrics(withoutDuration)) {
      return { ...withoutDuration, source: "lrclib" };
    }
  }

  // ---- Build probe queries -------------------------------------------------
  const queries: string[] = [];

  const structured = await lrclibGet<LyricsRecord[]>(
    `/search?${buildQuery({
      artist_name: artist,
      track_name: title,
      album_name: albumParam,
    })}`,
  );

  const byId = new Map<number, LyricsRecord>();
  const addAll = (records: LyricsRecord[] | null | undefined) => {
    for (const record of records || []) {
      if (record?.id) byId.set(record.id, { ...record, source: "lrclib" });
    }
  };
  addAll(structured);

  const earlyBest = pickBestCandidate([...byId.values()], meta, durationParam);
  if (earlyBest) return earlyBest;

  const addQuery = (value: string) => {
    const clean = value.trim();
    if (
      clean &&
      !queries.some((q) => q.toLowerCase() === clean.toLowerCase())
    ) {
      queries.push(clean);
    }
  };

  // Ordered by usefulness — the loop below stops at the first accepted match,
  // which keeps the number of LRCLIB requests per track small.
  addQuery(title);
  addQuery(`${artist} ${title}`);

  // LRCLIB's search is a literal substring match, so a stored title with an
  // extra phrase ("Dakhlak ya tayr el werwar" vs "Dakhlak Ya Tayr Waarwaar")
  // or a spelling variant ("Habaytak Bisayf" vs "Habaytak Besayf") returns
  // nothing for the full string but matches on the first few words together
  // with the artist. Prefix probes are what unlock those entries.
  const addPrefixProbes = (text: string, artistText: string) => {
    const tokens = text.split(/\s+/).filter(Boolean);
    for (let k = Math.min(2, tokens.length - 1); k >= 1; k--) {
      addQuery(`${artistText} ${tokens.slice(0, k).join(" ")}`);
    }
  };
  addPrefixProbes(title, artist);

  const titleTranslit = transliterateForSearch(title);
  const artistTranslit = transliterateForSearch(artist);
  if (titleTranslit !== title) {
    addQuery(titleTranslit);
    addQuery(`${artistTranslit} ${titleTranslit}`);
    addQuery(`${artist} ${titleTranslit}`);
    addPrefixProbes(titleTranslit, artistTranslit);
  }

  for (const canonical of await lookupCanonicalTitles(artist, title)) {
    addQuery(canonical);
    addQuery(`${artist} ${canonical}`);
  }

  addQuery(artist);
  if (artistTranslit !== artist) {
    addQuery(artistTranslit);
  }

  for (const query of queries.slice(0, 8)) {
    const results = await lrclibGet<LyricsRecord[]>(
      `/search?${buildQuery({ q: query })}`,
    );
    addAll(results);
    const bestSoFar = pickBestCandidate(
      [...byId.values()],
      meta,
      durationParam,
    );
    if (bestSoFar) return bestSoFar;
  }

  // ---- Pick the best acceptable candidate ----------------------------------
  const bestLrclib = pickBestCandidate(
    [...byId.values()],
    meta,
    durationParam,
  );

  if (bestLrclib) {
    return bestLrclib;
  }

  // ---- LLM normalization probes -------------------------------------------
  // The model supplies the other-script spelling of the song (Latin <-> Arabic)
  // which is used only as a search key for LRCLIB.
  {
    const normalized = await romanizeWithLlm(artist, title);
    if (normalized) {
      const llmQueries: string[] = [];
      const forms: { artist: string; title: string }[] = [];
      if (normalized.titleLatin) {
        forms.push({
          artist: normalized.artistLatin || artist,
          title: normalized.titleLatin,
        });
      }
      if (normalized.titleArabic) {
        forms.push({
          artist: normalized.artistArabic || artist,
          title: normalized.titleArabic,
        });
      }

      for (const form of forms) {
        llmQueries.push(form.title, `${form.artist} ${form.title}`);
      }

      const metas: LyricsMeta[] = [meta];
      for (const form of forms) {
        metas.push({
          artist: form.artist,
          title: form.title,
          album: meta.album,
        });
      }

      for (const query of [...new Set(llmQueries)].slice(0, 4)) {
        const results = await lrclibGet<LyricsRecord[]>(
          `/search?${buildQuery({ q: query })}`,
        );
        addAll(results);
        const candidates = [...byId.values()];
        for (const scope of metas) {
          const best = pickBestCandidate(candidates, scope, durationParam);
          if (best) return best;
        }
      }
    }
  }

  // ---- Genius fallback -----------------------------------------------------
  const geniusText = await fetchGeniusLyrics(artist, title);
  if (geniusText) {
    return {
      id: 0,
      trackName: title,
      artistName: artist,
      albumName: album,
      duration: durationParam ?? null,
      instrumental: false,
      plainLyrics: geniusText,
      syncedLyrics: null,
      source: "genius",
    };
  }

  // ---- Instrumental marker (conservative LLM check) -----------------------
  const isInstrumental = await detectInstrumentalWithLlm(
    artist,
    title,
    album,
  );
  if (isInstrumental) {
    return {
      id: 0,
      trackName: title,
      artistName: artist,
      albumName: album,
      duration: durationParam ?? null,
      instrumental: true,
      plainLyrics: null,
      syncedLyrics: null,
      source: "lrclib",
    };
  }

  return null;
}

/**
 * Formats lyrics as an LRC document with standard metadata headers.
 * @param record The lyrics record to serialize.
 * @param meta The track metadata used for the header tags.
 * @returns The `.lrc` file contents.
 */
export function buildLrcContent(
  record: LyricsRecord,
  meta: LyricsMeta,
): string {
  const headers = [
    `[ti:${record.trackName || meta.title}]`,
    `[ar:${record.artistName || meta.artist}]`,
  ];

  const album = record.albumName || meta.album;
  if (album && album !== "Unknown Album") {
    headers.push(`[al:${album}]`);
  }

  // The audio file's own duration is the ground truth for a sidecar next to it.
  const lengthSeconds = meta.duration || record.duration;
  if (lengthSeconds) {
    const minutes = Math.floor(lengthSeconds / 60);
    const seconds = Math.floor(lengthSeconds % 60);
    headers.push(
      `[length:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}]`,
    );
  }
  const sourceLabel =
    record.source === "genius" ? "Genius" : "LRCLIB";
  headers.push(`[re:${sourceLabel}]`, "[by:nona-metadata]");

  let body: string;
  if (record.instrumental) {
    body = "[00:00.00] \u266a Instrumental \u266a";
  } else if (record.syncedLyrics?.trim()) {
    body = record.syncedLyrics.trim();
  } else if (record.plainLyrics?.trim()) {
    // Plain lyrics (Genius / unsynced LRCLIB entries) are kept as plain lines;
    // Navidrome shows them as unsynced lyrics.
    body = record.plainLyrics.trim();
  } else {
    body = "";
  }

  if (!body) {
    return "";
  }

  return `${headers.join("\n")}\n${body}\n`;
}

/**
 * Writes lyrics to an `.lrc` sidecar next to the audio file.
 * @param record The lyrics record returned by {@link fetchLyrics}.
 * @param audioFilePath The organized audio file path.
 * @param meta The track metadata used for the header tags.
 * @returns The path to the written lyrics file, or null if there was nothing to write.
 */
export async function saveLyrics(
  record: LyricsRecord,
  audioFilePath: string,
  meta: LyricsMeta,
): Promise<string | null> {
  const content = buildLrcContent(record, meta);
  if (!content) {
    console.log(`Lyrics: Nothing to save for "${meta.title}"`);
    return null;
  }

  const lyricsPath = getLyricsFilePath(audioFilePath);

  try {
    await fs.writeFile(lyricsPath, content, "utf8");
    console.log(`Lyrics: Saved to ${lyricsPath}`);
    return lyricsPath;
  } catch (error) {
    console.warn(`Lyrics: Failed to write ${lyricsPath}:`, error);
    return null;
  }
}
