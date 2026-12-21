import { createErrorResponse, createJsonResponse } from "../middleware/cors.js";
import {
  searchMusic,
  type SearchSource,
  type SearchVersion,
} from "../services/youtubeSearch.js";

/**
 * Handle GET /search?q=... - resolve a song name to ranked downloadable links.
 */
export async function handleSearch(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const query = (url.searchParams.get("q") || "").trim();
    if (!query) {
      return createErrorResponse(
        "Missing 'q' query parameter. Usage: /search?q=song+name",
        undefined,
        400,
      );
    }

    const rawSource = (url.searchParams.get("source") || "youtube").toLowerCase();
    const source: SearchSource =
      rawSource === "soundcloud" || rawSource === "auto" ? rawSource : "youtube";
    const version: SearchVersion =
      url.searchParams.get("version") === "full" ? "full" : "studio";
    const limit = Number.parseInt(url.searchParams.get("limit") || "8", 10);

    const results = await searchMusic(query, {
      source,
      version,
      limit: Number.isFinite(limit) ? limit : 8,
    });

    return createJsonResponse({ query, source, version, results });
  } catch (error) {
    console.error("Search failed:", error);
    return createErrorResponse(
      "Search failed",
      (error as Error).message,
      502,
    );
  }
}
