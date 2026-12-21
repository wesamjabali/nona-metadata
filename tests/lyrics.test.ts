import { describe, expect, test } from "bun:test";
import {
  buildLrcContent,
  extractGeniusLyrics,
  transliterateForSearch,
} from "../src/services/lyrics.js";

describe("transliterateForSearch", () => {
  test("leaves Latin titles untouched", () => {
    expect(transliterateForSearch("Fairouz Li Beirut")).toBe(
      "Fairouz Li Beirut",
    );
  });

  test("splits the definite article into its own word", () => {
    expect(transliterateForSearch("أغداً ألقاك")).toBe("aghdan alkak");
    expect(transliterateForSearch("الهوا")).toBe("al hua");
  });

  test("drops diacritics but keeps letters", () => {
    expect(transliterateForSearch("إخلَعْ نَعلَكَ")).toBe("ikhlaa naalaka");
  });
});

describe("extractGeniusLyrics", () => {
  test("extracts nested lyric containers and drops the contributor header", () => {
    const html = `
      <div class="Lyrics__Root">
        <div data-lyrics-container="true" class="Lyrics__Container">
          <div data-exclude-from-selection="true" class="Header"><button>12 ContributorsLyrics</button></div>
          <span>First line</span><br><span>Second &amp; line</span><br><br>Third line
        </div>
      </div>`;
    const lyrics = extractGeniusLyrics(html);
    expect(lyrics).toBe("First line\nSecond & line\n\nThird line");
  });

  test("returns empty string when no lyrics container exists", () => {
    expect(extractGeniusLyrics("<html><body>nope</body></html>")).toBe("");
  });
});

describe("buildLrcContent", () => {
  const meta = { artist: "Fairouz", title: "Habaytak Besayf", album: "Habbaitak Be El Saif" };

  test("uses synced lyrics when present", () => {
    const lrc = buildLrcContent(
      {
        id: 1,
        trackName: "Habaytak Besayf",
        artistName: "Fairouz",
        albumName: "Habbaitak Be El Saif",
        duration: 200,
        instrumental: false,
        plainLyrics: null,
        syncedLyrics: "[00:01.00] حبيتك بالصيف",
        source: "lrclib",
      },
      meta,
    );
    expect(lrc).toContain("[re:LRCLIB]");
    expect(lrc).toContain("[00:01.00] حبيتك بالصيف");
  });

  test("keeps plain lyrics from Genius as unsynced lines", () => {
    const lrc = buildLrcContent(
      {
        id: 0,
        trackName: "Habaytak Besayf",
        artistName: "Fairouz",
        albumName: "Habbaitak Be El Saif",
        duration: 200,
        instrumental: false,
        plainLyrics: "line one\nline two",
        syncedLyrics: null,
        source: "genius",
      },
      meta,
    );
    expect(lrc).toContain("[re:Genius]");
    expect(lrc).toContain("line one\nline two");
  });

  test("marks instrumental tracks", () => {
    const lrc = buildLrcContent(
      {
        id: 2,
        trackName: "Dance of Maria",
        artistName: "Elias Rahbani",
        albumName: "Mosaic of the Orient",
        duration: 180,
        instrumental: true,
        plainLyrics: null,
        syncedLyrics: null,
        source: "lrclib",
      },
      meta,
    );
    expect(lrc).toContain("Instrumental");
  });
});
