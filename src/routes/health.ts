import { dirname, extname } from "path";
import { baseDirectory, musicFileExtensions } from "../config/constants.js";
import { createErrorResponse, createJsonResponse } from "../middleware/cors.js";
import { listFilesRecursively } from "../utils/directory.js";

const COVER_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"];

export interface LibraryHealth {
  totalFiles: number;
  tracks: number;
  albums: number;
  missingLyrics: string[];
  missingCoverFolders: string[];
  missingCoverTracks: string[];
}

/**
 * Handle GET /health - inspect the library for gaps: tracks without a lyrics
 * sidecar and album folders without a cover image.
 */
export async function handleLibraryHealth(_request: Request): Promise<Response> {
  try {
    const files = await listFilesRecursively(baseDirectory, baseDirectory);
    const relativeFiles = files.map((file) =>
      file.startsWith(baseDirectory + "/")
        ? file.slice(baseDirectory.length + 1)
        : file,
    );

    const lowerFiles = relativeFiles.map((file) => file.toLowerCase());

    const tracks = relativeFiles.filter((file) => {
      const lower = file.toLowerCase();
      return (musicFileExtensions as readonly string[]).some((ext) =>
        lower.endsWith(ext),
      );
    });

    // Mirror `findExistingLyrics`: a track has lyrics only when a non-empty
    // sidecar with the same basename and an `.lrc` extension sits beside it.
    const lyricsByBasename = new Set<string>();
    for (const lower of lowerFiles) {
      if (lower.endsWith(".lrc")) {
        lyricsByBasename.add(lower.replace(/\.lrc$/, ""));
      }
    }

    const missingLyrics = tracks.filter((track) => {
      const lower = track.toLowerCase();
      const stem = lower.replace(/\.[^.]+$/, "");
      return !lyricsByBasename.has(stem);
    });

    const foldersWithCover = new Set<string>();
    for (const file of relativeFiles) {
      const lower = file.toLowerCase();
      const dir = dirname(file);
      const base = lower.split("/").pop() || "";
      const ext = extname(base);
      if (
        COVER_EXTENSIONS.includes(ext) &&
        (base.startsWith("cover.") || base.startsWith("folder."))
      ) {
        foldersWithCover.add(dir.toLowerCase());
      }
    }

    const albumFolders = new Set(tracks.map((track) => dirname(track)));
    const missingCoverFolders = [...albumFolders].filter(
      (folder) => !foldersWithCover.has(folder.toLowerCase()),
    );
    const missingCoverSet = new Set(missingCoverFolders);
    const missingCoverTracks = tracks.filter((track) =>
      missingCoverSet.has(dirname(track)),
    );

    const health: LibraryHealth = {
      totalFiles: relativeFiles.length,
      tracks: tracks.length,
      albums: albumFolders.size,
      missingLyrics,
      missingCoverFolders,
      missingCoverTracks,
    };

    return createJsonResponse(health);
  } catch (error) {
    console.error("Library health failed:", error);
    return createErrorResponse(
      "Failed to inspect library health",
      (error as Error).message,
    );
  }
}
