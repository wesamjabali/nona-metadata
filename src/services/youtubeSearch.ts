import { execFile } from "child_process";
import { musicSimilarity } from "../utils/musicMatching.js";

/**
 * Song-name search for the web UI: turns a query into ranked, downloadable
 * candidates using the same yt-dlp search + scoring heuristics as the local
 * `nona` CLI (`mcp/nona_mcp.py`). Kept in TypeScript so the server can serve
 * it without shelling out to the MCP client.
 */

export type SearchSource = "youtube" | "soundcloud" | "auto";
export type SearchVersion = "studio" | "full";

export interface SearchCandidate {
  title: string;
  uploader: string;
  duration: number | null;
  url: string;
  view_count: number | null;
  thumbnail: string | null;
  source: string;
  rank: number;
  score: number;
}

const NOISE_WORDS = [
  "remix", "cover", "reaction", "karaoke", "instrumental", "slowed",
  "reverb", "sped up", "nightcore", "mashup", "tutorial", "loop",
  "extended", "1 hour", "one hour", "8d audio", "bass boosted", "teaser",
  "bootleg", "edit", "vip mix", "flip", "rework", "audition", "the voice",
  "x factor", "arab idol", "tribute", "impersonat",
];
const LIVE_WORDS = [
  "live", "concert", "festival", "unplugged", "acoustic", "session",
  "on tour", "in concert", "at the", "mtv", "nobel", "coke studio",
  "orchestra", "symphony", "audience", "soundcheck", "rehearsal",
  "soundtrack", "remake", "revisited", "anniversary edition",
];
const STUDIO_WORDS = [
  "audio", "album version", "studio version", "original version",
  "original recording", "full song", "official",
];
const TOPIC_BONUS = 6.0;
const CHANNEL_NOISE = new Set(["topic", "vevo", "official"]);
const SOURCE_BONUS: Record<string, number> = {
  youtube: 1.5,
  soundcloud: 0.0,
};
const DURATION_IDEAL: [number, number] = [60, 600];
const DURATION_OK: [number, number] = [30, 1800];
const FULL_MIN_SECONDS = 1200;
const CONCERT_SECONDS = 5400;
const SHORT_WORDS = [
  "part 1", "part 2", "part 3", "part one", "part two", "excerpt", "clip",
  "short version", "radio edit", "teaser", "مقطع", "جزء", "مختصر",
];
const FULL_WORDS = [
  "complete", "full version", "full song", "كاملة", "كامله", "الكاملة",
  "full", "live at", "حفلة كاملة",
];
const STOPWORDS = new Set([
  "the", "a", "an", "and", "by", "of", "for", "feat", "ft", "with",
  "official", "video", "audio", "song", "track", "lyrics", "lyric", "hd",
  "hq", "full", "album", "music",
]);

const ARABIC_TRANSLIT: Record<string, string> = {
  "ا": "a", "أ": "a", "إ": "i", "آ": "a", "ٱ": "a", "ب": "b", "ت": "t",
  "ث": "th", "ج": "j", "ح": "h", "خ": "kh", "د": "d", "ذ": "dh", "ر": "r",
  "ز": "z", "س": "s", "ش": "sh", "ص": "s", "ض": "d", "ط": "t", "ظ": "z",
  "ع": "a", "غ": "gh", "ف": "f", "ق": "q", "ك": "k", "ل": "l", "م": "m",
  "ن": "n", "ه": "h", "و": "u", "ي": "i", "ى": "a", "ة": "a", "ء": "",
  "ئ": "", "ؤ": "", "پ": "p", "چ": "ch", "ژ": "zh", "گ": "g",
};

export function normalizeText(text: string, stripBrackets = true): string {
  let value = (text || "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
  if (stripBrackets) {
    value = value.replace(/[\(\[\{][^\)\]\}]*[\)\]\}]/g, " ");
  }
  value = value.replace(/[^\p{L}\p{N}\s]+/gu, " ");
  return value.replace(/\s+/g, " ").trim();
}

export function tokenize(text: string, stripBrackets = true): string[] {
  const raw = normalizeText(text, stripBrackets)
    .split(" ")
    .filter((token) => token && !STOPWORDS.has(token));

  const out: string[] = [];
  let run: string[] = [];
  for (const token of raw) {
    if (token.length === 1) {
      run.push(token);
      continue;
    }
    if (run.length > 1) {
      out.push(run.join(""));
    } else if (run.length) {
      out.push(...run);
    }
    run = [];
    out.push(token);
  }
  if (run.length > 1) {
    out.push(run.join(""));
  } else if (run.length) {
    out.push(...run);
  }
  return out;
}

function transliterateArabic(token: string): string {
  return [...token].map((ch) => ARABIC_TRANSLIT[ch] ?? ch).join("");
}

function matchKey(token: string): string {
  let value = token;
  if (/[\u0600-\u06ff]/.test(value)) {
    value = transliterateArabic(value);
  }
  value = value.replace(/y/g, "i");
  return value.replace(/(.)\1+/g, "$1");
}

function similar(a: string, b: string, threshold = 0.78): boolean {
  const keyA = matchKey(a);
  const keyB = matchKey(b);
  if (keyA === keyB) return true;
  if (keyA.length < 3 || keyB.length < 3) return false;
  if (keyA.includes(keyB) || keyB.includes(keyA)) return true;
  return musicSimilarity(a, b) >= threshold;
}

function phrasePresent(haystack: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").toLowerCase();
  return new RegExp(`(?<![0-9a-z])${escaped}(?![0-9a-z])`).test(
    (haystack || "").toLowerCase(),
  );
}

function isTopicChannel(uploader: string): boolean {
  return phrasePresent(uploader || "", "topic");
}

function isArtistChannel(uploader: string, query: string): boolean {
  const channelTokens = tokenize(uploader).filter((t) => !CHANNEL_NOISE.has(t));
  if (channelTokens.length === 0) return false;
  const latin = channelTokens.filter((t) => /[a-z]/.test(t));
  const comparable = latin.length ? latin : channelTokens;
  const queryTokens = tokenize(query);
  return comparable.every((ct) =>
    queryTokens.some((qt) => similar(ct, qt, 0.75)),
  );
}

export function scoreCandidate(
  candidate: Omit<SearchCandidate, "score">,
  query: string,
  version: SearchVersion = "studio",
): number {
  const title = candidate.title || "";
  const uploader = candidate.uploader || "";
  const qTokens = tokenize(query);
  const recallTokens = tokenize(title, false);
  const tTokens = tokenize(title);
  if (qTokens.length === 0) return 0;

  const matched = qTokens.filter((tok) =>
    recallTokens.some((t) => similar(tok, t)),
  ).length;
  const coverage = matched / qTokens.length;
  const precision = tTokens.length ? matched / tTokens.length : 0;
  let score = coverage * 8.0 + precision * 5.0;
  if (coverage === 1.0) score += 3.0;

  score -= 0.5 * Math.max(0, tTokens.length - qTokens.length - 2);

  if (isArtistChannel(uploader, query)) score += 6.0;
  if (isTopicChannel(uploader)) score += TOPIC_BONUS;

  const lowered = title.toLowerCase();
  const asked = query.toLowerCase();
  const duration = candidate.duration;

  if (version === "full") {
    if (duration === null) score -= 1.5;
    if (duration) {
      if (duration >= FULL_MIN_SECONDS) score += 4.0;
      else if (duration >= 900) score += 2.5;
      else if (duration >= 600) score += 1.0;
      else if (duration < 300) score -= 4.0;
      if (duration > CONCERT_SECONDS) score -= 3.0;
    }
    for (const word of SHORT_WORDS) {
      if (phrasePresent(lowered, word) && !phrasePresent(asked, word)) {
        score -= 3.0;
      }
    }
    for (const word of FULL_WORDS) {
      if (phrasePresent(lowered, word)) score += 2.0;
    }
    for (const word of LIVE_WORDS) {
      if (phrasePresent(lowered, word) && !phrasePresent(asked, word)) {
        score -= 1.5;
      }
    }
  } else {
    for (const word of NOISE_WORDS) {
      if (phrasePresent(lowered, word) && !phrasePresent(asked, word)) {
        score -= 3.0;
      }
    }
    for (const word of LIVE_WORDS) {
      if (phrasePresent(lowered, word) && !phrasePresent(asked, word)) {
        score -= 4.5;
      }
    }
    for (const word of STUDIO_WORDS) {
      if (phrasePresent(lowered, word)) score += 2.0;
    }
    if (duration) {
      if (duration >= DURATION_IDEAL[0] && duration <= DURATION_IDEAL[1]) {
        score += 2.0;
      } else if (duration < DURATION_OK[0] || duration > DURATION_OK[1]) {
        score -= 2.0;
      }
    }
  }

  const views = candidate.view_count || 0;
  score += Math.min(Math.sqrt(views) / 200.0, 8.0);
  score += SOURCE_BONUS[candidate.source] ?? 0.0;
  score += Math.max(0.0, 2.0 - 0.5 * candidate.rank);

  return Math.round(score * 1000) / 1000;
}

function parseNumber(value: string): number | null {
  if (!value || value === "NA" || value === "None") return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

function runSearch(
  query: string,
  source: "youtube" | "soundcloud",
  limit: number,
): Promise<Omit<SearchCandidate, "score">[]> {
  const prefix = source === "youtube" ? "ytsearch" : "scsearch";
  const template =
    "%(title)s\t%(uploader,channel|)s\t%(duration|)s\t%(webpage_url,url|)s\t%(view_count|)s\t%(id|)s";
  return new Promise((resolve, reject) => {
    execFile(
      "yt-dlp",
      [
        "--no-warnings",
        "--ignore-errors",
        "--flat-playlist",
        "--print",
        template,
        `${prefix}${limit}:${query}`,
      ],
      { maxBuffer: 1024 * 1024 * 10, timeout: 90000 },
      (error, stdout, stderr) => {
        if (error && !stdout.trim()) {
          return reject(
            new Error(`Search failed: ${stderr.trim().slice(0, 300) || error.message}`),
          );
        }
        const candidates: Omit<SearchCandidate, "score">[] = [];
        const lines = (stdout || "").split("\n").filter((l) => l.trim());
        lines.forEach((line, position) => {
          const parts = (line.split("\t").concat(["", "", "", "", "", ""])).slice(
            0,
            6,
          );
          const [title, uploader, durationRaw, url, viewsRaw, id] = parts;
          if (!url || url === "NA") return;
          const duration =
            parseNumber(durationRaw) !== null ? parseNumber(durationRaw) : null;
          const thumbnail =
            source === "youtube" && id && id !== "NA"
              ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg`
              : null;
          candidates.push({
            title: title === "NA" ? "" : title,
            uploader: uploader === "NA" ? "" : uploader,
            duration,
            url,
            view_count: parseNumber(viewsRaw),
            thumbnail,
            source,
            rank: position,
          });
        });
        resolve(candidates);
      },
    );
  });
}

export async function searchMusic(
  query: string,
  options: {
    source?: SearchSource;
    limit?: number;
    version?: SearchVersion;
  } = {},
): Promise<SearchCandidate[]> {
  const trimmed = (query || "").trim();
  if (!trimmed) return [];
  const source = options.source || "youtube";
  const limit = Math.min(Math.max(options.limit || 8, 3), 20);
  const version = options.version || "studio";

  const sources: ("youtube" | "soundcloud")[] =
    source === "auto" ? ["youtube", "soundcloud"] : [source];

  const ranked: SearchCandidate[] = [];
  const errors: string[] = [];
  for (const src of sources) {
    try {
      const hits = await runSearch(trimmed, src, limit);
      for (const hit of hits) {
        ranked.push({
          ...hit,
          score: scoreCandidate(hit, trimmed, version),
        });
      }
    } catch (error) {
      errors.push((error as Error).message);
    }
  }

  if (ranked.length === 0 && errors.length) {
    throw new Error(errors.join("; "));
  }

  ranked.sort(
    (a, b) => b.score - a.score || (b.view_count || 0) - (a.view_count || 0),
  );
  return ranked.slice(0, limit);
}
