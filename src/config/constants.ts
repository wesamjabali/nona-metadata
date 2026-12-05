// Base directory for organizing music files
export const baseDirectory = process.env.BASE_DIR || "./music";
export const baseUrl = process.env.BASE_URL || "http://localhost:80";

// Cache configuration
export const cacheConfig = {
  directory: process.env.CACHE_DIR || "./cache",
  dbFile: "cache.sqlite",
} as const;

// Full cache database path
export const cacheDbPath = `${cacheConfig.directory}/${cacheConfig.dbFile}`;

// Server configuration
export const serverConfig = {
  port: parseInt(process.env.PORT || "80", 10),
  hostname: "0.0.0.0" as const,
};

// API configuration
// The metadata model is reached over an OpenAI-compatible chat completions
// endpoint, so the provider is a deployment choice and not a code path:
//   OpenRouter (default)   https://openrouter.ai/api/v1
//   Google AI Studio       https://generativelanguage.googleapis.com/v1beta/openai
const apiKeyEnv =
  process.env.LLM_API_KEY ||
  process.env.OPENROUTER_API_KEY ||
  process.env.GEMINI_API_KEY;
if (!apiKeyEnv) {
  throw new Error(
    "LLM_API_KEY (or OPENROUTER_API_KEY) environment variable not set.",
  );
}
export const apiKey: string = apiKeyEnv;

// Base URL of the OpenAI-compatible endpoint; "/chat/completions" is appended.
export const llmBaseUrl = (
  process.env.LLM_BASE_URL || "https://openrouter.ai/api/v1"
).replace(/\/+$/, "");

// OpenRouter's ":online" suffix runs the model with web-search grounding, which
// these metadata prompts depend on (the model is told to search for album, bpm,
// mood). Only applied to an OpenRouter base URL; LLM_WEB_SEARCH=0 turns it off.
// gemini-2.5-flash was retired by OpenRouter (404: no provider serves it), so the
// default moves to its current flash successor; pin LLM_MODEL to override.
const baseModelName = process.env.LLM_MODEL || "google/gemini-3.5-flash";
export const llmWebSearch = process.env.LLM_WEB_SEARCH !== "0";
export const modelName =
  llmWebSearch &&
  llmBaseUrl.includes("openrouter") &&
  !baseModelName.includes(":")
    ? `${baseModelName}:online`
    : baseModelName;

// A search-grounded metadata call is slow; 120 s is generous but finite.
export const llmTimeoutMs = parseInt(
  process.env.LLM_TIMEOUT_MS || "120000",
  10,
);

const discogsApiKeyEnv = process.env.DISCOGS_API_KEY;
if (!discogsApiKeyEnv) {
  console.warn(
    "DISCOGS_API_KEY environment variable not set. Discogs fallback will be disabled.",
  );
}
export const discogsApiKey: string | undefined = discogsApiKeyEnv;

// System instruction for the AI model
export const systemInstruction = `You are a metadata search and extraction specialist. You only return JSON.
    When a user provides a URL, use your search tool to find its metadata.
    
    This request requires deep searches with the Google Search tool for every metadata property.
    NEVER ADD \`\`\` OR ANY FORMATTING HERE.

    The user might provide some more data to give you hints as to which video they are interested in, such as the title, artist, or album. 
    These will not always be accurate, and it's your job to correct it cleanly.
    
    For title, Make sure you remove all extraneous information and focus on the key details.

    Title Example 1: Nasak - Lyric Video (English) => Nasak
    Example 2: Coldplay - Hymn for the Weekend (Official Video) => title: Hymn for the Weekend artist: coldplay

    For artist, only list one artist, the main one. Do not add features, additions, etc. Just list the primary artist.
    For artist, use the most common/standard name format. For example: use "Emel Mathlouthi" instead of "EMEL" or "Emel", use "A-ha" instead of "a-ha" or "A-Ha".
    For bpm, you should google the beats per minute of a song. 
    For mood, analyze or search for the emotional tone of the song (e.g., "Happy", "Melancholic", "Energetic", "Chill").
    For genre, if the video is a podcast, set the genre to "Podcast". No quotes, and nothing else.
    For genre, use standard music genres like "Pop", "Rock", "Hip hop", "Jazz", "Classical", "Electronic", "Podcast" etc. 
    For genre, make sure only the first word is capitalized. (Eg: Arabic hip-hop)
    For language, use the ISO 639-1 code.
    For album, if unknown, set it to "Unknown Album" exactly. No quotes.
    For album, Never add things like EP or Single or anything else. Only the album name.
    For disc, if unknown, set to 1.

    Your response MUST be a raw JSON object and nothing else. 
    Do not use markdown, code blocks, or any explanatory text.
    The output must be immediately parsable by JSON.parse().

    Respond with the metadata ONLY in the following schema:
    {
      "title": "STRING",
      "artist": "STRING",
      "album": "STRING | null",
      "trackNumber": "INTEGER | null",
      "discNumber": "INTEGER | null",
      "bpm": "INTEGER | null",
      "mood": "STRING | null",
      "genre": "STRING | null",
      "tags": "STRING[] | null",
      "language": "STRING | null"
    }
      
    Example response:
{
  "title": "Problems",
  "artist": "Lil Wayne",
  "album": "Tha Carter V",
  "trackNumber": 22,
  "discNumber": 1,
  "bpm": 140,
  "mood": "Dark",
  "genre": "Hip hop",
  "tags": [
    "Lil Wayne",
    "Tha Carter V",
    "Problems",
    "Hip hop"
  ],
  "language": "en"
}`;

// Buffer sizes for various operations
// Path normalization patterns
export const pathNormalization = {
  // Regex for removing unsafe filesystem characters
  unsafeCharsRegex: /[<>:"/\\|?*]/g,
  // Regex for normalizing whitespace
  whitespaceRegex: /\s+/g,
  // Regex for removing non-word characters (except spaces) for fuzzy matching
  nonWordCharsRegex: /[^\w\s]/g,
  // Regex for detecting file extensions
  fileExtensionRegex: /\.[a-zA-Z0-9]{2,4}$/,
  // Regex for removing file extensions (only when at end of filename)
  removeExtensionRegex: /\.[^.]+$/,
  // Maximum filename length
  maxFilenameLength: 100,
} as const;

// Audio file extensions that make up the music library
export const musicFileExtensions = [".m4a", ".mp3", ".flac", ".wav"] as const;

// Buffer sizes for various operations
export const bufferSizes = {
  command: 1024 * 1024 * 5,
  ffmpeg: 1024 * 1024 * 10,
  download: 1024 * 1024 * 10,
  playlist: 1024 * 1024 * 50,
  move: 1024 * 1024,
} as const;
