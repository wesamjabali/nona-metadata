import { promises as fs } from "fs";
import { extname, join, resolve, sep } from "path";
import { baseDirectory, musicFileExtensions } from "../config/constants.js";
import { corsHeaders, createErrorResponse } from "../middleware/cors.js";

const MIME_TYPES: Record<string, string> = {
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
};

/**
 * Handle GET /stream?file=Artist/Album/Track.m4a - serve an audio file with
 * HTTP Range support so the browser `<audio>` element can seek and preview a
 * track without downloading it whole first.
 */
export async function handleStream(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const filePath = url.searchParams.get("file");
    if (!filePath) {
      return createErrorResponse(
        "Missing 'file' query parameter. Usage: /stream?file=Artist/Album/Track.m4a",
        undefined,
        400,
      );
    }

    const absolutePath = resolve(join(baseDirectory, filePath));
    const resolvedBase = resolve(baseDirectory);
    if (absolutePath !== resolvedBase && !absolutePath.startsWith(resolvedBase + sep)) {
      return createErrorResponse("Invalid file path", undefined, 400);
    }

    const extension = extname(absolutePath).toLowerCase();
    if (!(musicFileExtensions as readonly string[]).includes(extension)) {
      return createErrorResponse("Not an audio file", undefined, 400);
    }

    let stats;
    try {
      stats = await fs.stat(absolutePath);
    } catch {
      return createErrorResponse("File not found", undefined, 404);
    }

    const totalSize = stats.size;
    const contentType = MIME_TYPES[extension] || "application/octet-stream";
    const rangeHeader = request.headers.get("range");

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (match) {
        const start = match[1] ? Number.parseInt(match[1], 10) : 0;
        const end = match[2]
          ? Math.min(Number.parseInt(match[2], 10), totalSize - 1)
          : totalSize - 1;

        if (
          Number.isNaN(start) ||
          Number.isNaN(end) ||
          start > end ||
          start >= totalSize
        ) {
          return new Response(null, {
            status: 416,
            headers: {
              "Content-Range": `bytes */${totalSize}`,
              ...corsHeaders,
            },
          });
        }

        const length = end - start + 1;
        const buffer = Buffer.alloc(length);
        const handle = await fs.open(absolutePath, "r");
        try {
          await handle.read(buffer, 0, length, start);
        } finally {
          await handle.close();
        }

        return new Response(buffer, {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(length),
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Cache-Control": "public, max-age=3600",
            ...corsHeaders,
          },
        });
      }
    }

    const data = await fs.readFile(absolutePath);
    return new Response(data, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(totalSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=3600",
        ...corsHeaders,
      },
    });
  } catch (error) {
    console.error("Stream failed:", error);
    return createErrorResponse("Failed to stream file", (error as Error).message);
  }
}
