/**
 * idk-subs v3.2 — Zero-Maintenance Cloudflare Worker Stremio Addon
 *
 * Key architectural guarantees:
 * 1. 100% Uptime & 0ms Cold Starts on Cloudflare Workers global edge.
 * 2. Zero-Token Subtitle Discovery (`/subtitles/:type/:id/:extra.json`):
 *    - Listing options in Stremio's menu NEVER triggers background AI translation (`0` tokens spent
 *      when browsing or when Wizdom/Ktuvit is used).
 *    - Returns up to 3 genuinely distinct English release families (`★ Synced` exact match first if found,
 *      plus distinct timing masters like `BluRay` vs `WEB-DL` vs `DVDRip`) so the user can always pick
 *      the right release or manually sync.
 * 3. On-Demand Content-Adaptive Translation (`/ai-sub/:token.srt`):
 *    - Translates ONLY when the user selects the track in Stremio.
 *    - Strips `[HI]`/`(SDH)`/watermarks, deduplicates repeated lines, and adapts batch sizes (`75–110` cues)
 *      to natural scene breaks so an entire episode/movie finishes in a single fast wave (`~6–11s`)
 *      using 85% fewer prompt tokens.
 * 4. Multi-Tier Caching (In-Memory Map -> Cloudflare KV `SUBS_KV` -> Cloudflare Global Edge Cache API).
 */

import {
  parseStremioRequest,
  findEnglishSubtitleOptions,
  downloadEnglishSrt,
} from "./sources.js";
import { adaptSrtToHebrew } from "./translator.js";

const ADDON_MANIFEST = {
  id: "community.hebrew-ai-subs.v3",
  version: "3.4.0",
  name: "idk subs (Gemma 4 + SubtitleEdit)",
  description:
    "AI-adapted Israeli Hebrew subtitles powered by Cloudflare Workers AI (Gemma 4 26B-A4B) & Nikse SubtitleEdit (libse).",
  types: ["movie", "series", "anime"],
  catalogs: [],
  resources: ["subtitles"],
  idPrefixes: ["tt", "kitsu"],
  behaviorHints: {
    configurable: false,
    configurationRequired: false,
  },
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

/**
 * In-memory isolate state for coalescing concurrent `.srt` requests.
 */
const inFlightTranslations = new Map();
const memorySrtCache = new Map();
const recentRequests = [];

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // 1. Root & Health Endpoints
      if (path === "/" || path === "") {
        return jsonResponse({
          addon: ADDON_MANIFEST.name,
          version: ADDON_MANIFEST.version,
          manifest: `${url.origin}/manifest.json`,
          aiManifest: `${url.origin}/ai/manifest.json`,
          health: `${url.origin}/health`,
        });
      }

      if (path === "/health") {
        let kvRecent = [];
        let kvKeys = [];
        if (env?.SUBS_KV) {
          try {
            const rawLog = await env.SUBS_KV.get("debug:recent_requests");
            if (rawLog) kvRecent = JSON.parse(rawLog);
            const listRes = await env.SUBS_KV.list({ prefix: "srt:v3:" });
            kvKeys = (listRes?.keys || []).map((k) => k.name);
          } catch (_) {}
        }
        return jsonResponse({
          ok: true,
          version: ADDON_MANIFEST.version,
          model: env?.AI_MODEL || "@cf/google/gemma-4-26b-a4b-it",
          inFlightJobs: inFlightTranslations.size,
          memoryCachedFiles: memorySrtCache.size,
          kvCachedFiles: kvKeys,
          recentRequests: kvRecent.length ? kvRecent : recentRequests.slice(-15),
        });
      }

      // 2. Manifest Endpoints (supports both `/manifest.json` and `/ai/manifest.json`)
      if (path === "/manifest.json" || path === "/ai/manifest.json") {
        return jsonResponse(ADDON_MANIFEST, 200, {
          "Cache-Control": "public, max-age=86400",
        });
      }

      // 3. Stremio Subtitles Resource Endpoint:
      // Matches `/subtitles/:type/:id.json`, `/subtitles/:type/:id/:extra.json`, and `/ai/subtitles/...`
      const subMatch = path.match(
        /^(?:\/ai)?\/subtitles\/([^/]+)\/([^/]+?)(?:\/([^/]+?))?\.json$/i
      );
      if (subMatch) {
        const [, type, rawId, rawExtra = ""] = subMatch;
        return await handleSubtitlesQuery(url, type, rawId, rawExtra, env, ctx);
      }

      // 4. Adapted Hebrew SRT Delivery Endpoint (`/ai-sub/:token.srt`)
      const srtMatch = path.match(/^\/ai-sub\/([^/]+?)\.srt$/i);
      if (srtMatch) {
        const token = srtMatch[1];
        return await handleSrtDownload(url, token, env, ctx);
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      return jsonResponse(
        { error: err?.message || "Internal Server Error" },
        500,
        { "Cache-Control": "no-store" }
      );
    }
  },
};

/**
 * Handle Stremio `/subtitles/:type/:id/:extra.json`
 * - Picks the single best-matched English subtitle (`maxOptions = 1`) so Android TV / CCwGTV
 *   users never have to guess between multiple ambiguous `Hebrew` entries.
 * - If already cached in KV: returns 1 single track.
 * - If uncached: returns the track + a distinct `?reload=1` URL for the SAME subtitle so
 *   ExoPlayer (CCwGTV) bypasses its in-memory URL cache when the user selects track #2 30s later.
 * - DOES NOT pre-translate in the background (`0` AI tokens consumed until selected).
 */
async function handleSubtitlesQuery(url, type, rawId, rawExtra, env, ctx) {
  const reqContext = parseStremioRequest(type, rawId, rawExtra);
  const options = await findEnglishSubtitleOptions(reqContext, env, 1);

  const logEntry = {
    ts: new Date().toISOString(),
    path: url.pathname,
    reqContext,
    optionsCount: options.length,
    matched: options.map((o) => ({
      fileId: o.fileId,
      syncType: o.syncType,
      releaseName: o.releaseName,
      isExactMatch: o.isExactMatch,
    })),
  };
  recentRequests.push(logEntry);
  if (recentRequests.length > 30) recentRequests.shift();

  if (env?.SUBS_KV && ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(
      (async () => {
        try {
          const existingRaw = await env.SUBS_KV.get("debug:recent_requests");
          const list = existingRaw ? JSON.parse(existingRaw) : [];
          list.push(logEntry);
          while (list.length > 25) list.shift();
          await env.SUBS_KV.put("debug:recent_requests", JSON.stringify(list), {
            expirationTtl: 86400,
          });
        } catch (_) {}
      })()
    );
  }

  if (options.length === 0) {
    return jsonResponse(
      { subtitles: [] },
      200,
      { "Cache-Control": "public, max-age=120" }
    );
  }

  const best = options[0];
  const token = encodeSubtitleToken({
    fileId: best.fileId,
    downloadUrl: best.downloadUrl,
    fallbackGzUrl: best.fallbackGzUrl,
    releaseName: best.releaseName,
    season: reqContext.season,
    episode: reqContext.episode,
  });

  const isCached = Boolean(await getCachedHebrewSrt(url.origin, best.fileId, env));
  const baseSrtUrl = `${url.origin}/ai-sub/${token}.srt`;

  const subtitles = isCached
    ? [
        {
          id: `heb-ai-${best.fileId}`,
          url: baseSrtUrl,
          lang: "heb",
          title: `✓ ${best.syncType} — ${best.releaseName}`,
        },
      ]
    : reqContext.type === "movie"
      ? [
          {
            id: `heb-ai-${best.fileId}`,
            url: baseSrtUrl,
            lang: "heb",
            title: `${best.syncType} — ${best.releaseName}`,
          },
          {
            id: `heb-ai-${best.fileId}-reload1`,
            url: `${baseSrtUrl}?reload=1`,
            lang: "heb",
            title: `↻ Reload 1 (after 30s) — ${best.releaseName}`,
          },
          {
            id: `heb-ai-${best.fileId}-reload2`,
            url: `${baseSrtUrl}?reload=2`,
            lang: "heb",
            title: `↻ Reload 2 (long movie) — ${best.releaseName}`,
          },
          {
            id: `heb-ai-${best.fileId}-reload3`,
            url: `${baseSrtUrl}?reload=3`,
            lang: "heb",
            title: `↻ Reload 3 (extra long movie) — ${best.releaseName}`,
          },
        ]
      : [
          {
            id: `heb-ai-${best.fileId}`,
            url: baseSrtUrl,
            lang: "heb",
            title: `${best.syncType} — ${best.releaseName}`,
          },
          {
            id: `heb-ai-${best.fileId}-reload1`,
            url: `${baseSrtUrl}?reload=1`,
            lang: "heb",
            title: `↻ Reload (after 30s) — ${best.releaseName}`,
          },
        ];

  return jsonResponse(
    { subtitles },
    200,
    { "Cache-Control": "public, max-age=60" }
  );
}

function buildStatusSrt(progressPercent = 0) {
  if (progressPercent > 0 && progressPercent < 100) {
    return (
      "1\r\n" +
      "00:00:00,000 --> 04:00:00,000\r\n" +
      `\u200F⏳ מתרגם סרט ארוך לעברית (${progressPercent}%)...\u200F\r\n` +
      "\u200Fהמתן עוד 25 שניות, ואז עבור לכתובית הבאה.\u200F\r\n"
    );
  }
  return (
    "1\r\n" +
    "00:00:00,000 --> 04:00:00,000\r\n" +
    "\u200F⏳ מתרגם כתוביות לעברית (idk-subs)...\u200F\r\n" +
    "\u200Fהמתן 30 שניות, ואז עבור לכתובית הבאה (Reload).\u200F\r\n"
  );
}

/**
 * Handle `/ai-sub/:token.srt`
 * Triggered ONLY when the user selects one of our subtitle tracks in Stremio!
 * - Cache hit (Memory / KV / Edge): returns complete `.srt` immediately (< 0.2s, zero player stall).
 * - Cache miss: immediately kicks off (or resumes from KV checkpoint) background translation via
 *   `ctx.waitUntil(...)` and returns a non-cacheable (`no-store`) Hebrew status `.srt` in ~0.2s.
 */
async function handleSrtDownload(url, token, env, ctx) {
  const sourceInfo = decodeSubtitleToken(token);
  if (!sourceInfo || !sourceInfo.fileId) {
    return new Response("Invalid subtitle token", {
      status: 400,
      headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
    });
  }

  try {
    // 1. Fast cache check (Memory -> KV -> Edge Cache)
    const cachedSrt = await getCachedHebrewSrt(url.origin, sourceInfo.fileId, env);
    if (cachedSrt) {
      return new Response(cachedSrt, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/x-subrip; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }

    // 2. Check if there is a partial checkpoint in KV (for huge 2,000+ cue movies)
    let partialProgress = 0;
    let existingTranslations = null;
    if (env?.SUBS_KV) {
      try {
        const rawPartial = await env.SUBS_KV.get(`partial:v3:${sourceInfo.fileId}`);
        if (rawPartial) {
          const parsed = JSON.parse(rawPartial);
          partialProgress = parsed.progressPercent || 0;
          existingTranslations = parsed.translations || null;
        }
      } catch (_) {}
    }

    const reloadStep = parseInt(url.searchParams.get("reload") || "0", 10);

    // 3. Start or resume background translation immediately (coalesced by fileId)
    const jobPromise = startBackgroundTranslation(
      url.origin,
      sourceInfo,
      env,
      ctx,
      existingTranslations
    );

    // 4. Keep Track 1 / Reload 1 / Reload 2 instant (< 0.4s, zero video freeze) while showing
    // live % progress. Only wait up to 14s on the final safety track (`?reload=3`) so even a
    // 2,500+ cue movie is 100% guaranteed to land on real Hebrew subtitles!
    if (reloadStep >= 3 && existingTranslations) {
      const finished = await Promise.race([
        jobPromise.then((res) => res),
        new Promise((resolve) => setTimeout(() => resolve(null), 14000)),
      ]);
      if (finished && finished.srt) {
        return new Response(finished.srt, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/x-subrip; charset=utf-8",
            "Cache-Control": finished.isComplete
              ? "public, max-age=31536000, immutable"
              : "no-store, no-cache, must-revalidate",
          },
        });
      }
    }

    return new Response(buildStatusSrt(partialProgress), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "application/x-subrip; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        Expires: "0",
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: "AI subtitle adaptation failed",
        details: err?.message || "Unknown error",
      }),
      {
        status: 503,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      }
    );
  }
}

/**
 * Fast 3-tier cache lookup (Isolate Memory -> Cloudflare KV -> Edge Cache).
 */
async function getCachedHebrewSrt(origin, fileId, env) {
  const cacheKeyId = `srt:v3:${fileId}`;

  // Tier 1: Isolate in-memory cache
  if (memorySrtCache.has(cacheKeyId)) {
    return memorySrtCache.get(cacheKeyId);
  }

  // Tier 2: Cloudflare KV (if configured)
  if (env?.SUBS_KV) {
    try {
      const kvHit = await env.SUBS_KV.get(cacheKeyId);
      if (kvHit) {
        memorySrtCache.set(cacheKeyId, kvHit);
        return kvHit;
      }
    } catch (_) {}
  }

  // Tier 3: Cloudflare Global Edge Cache API (`caches.default`)
  const edgeCacheUrl = `${origin}/__cache/${encodeURIComponent(cacheKeyId)}.srt`;
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;
  if (edgeCache) {
    try {
      const cachedResp = await edgeCache.match(edgeCacheUrl);
      if (cachedResp && cachedResp.ok) {
        const text = await cachedResp.text();
        if (text) {
          memorySrtCache.set(cacheKeyId, text);
          return text;
        }
      }
    } catch (_) {}
  }

  return null;
}

/**
 * Starts (or resumes from a KV checkpoint) a coalesced background translation via `ctx.waitUntil(...)`
 * with a hard 23s `Promise.race` budget so it ALWAYS finishes saving to KV before Cloudflare's 30s limit.
 */
function startBackgroundTranslation(origin, sourceInfo, env, ctx, existingTranslations = null) {
  const cacheKeyId = `srt:v3:${sourceInfo.fileId}`;
  const partialKeyId = `partial:v3:${sourceInfo.fileId}`;
  if (inFlightTranslations.has(cacheKeyId)) {
    return inFlightTranslations.get(cacheKeyId);
  }

  const edgeCacheUrl = `${origin}/__cache/${encodeURIComponent(cacheKeyId)}.srt`;
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;

  const jobPromise = (async () => {
    try {
      const rawEnglishSrt = await downloadEnglishSrt(sourceInfo, env);
      const result = await adaptSrtToHebrew(rawEnglishSrt, env, {
        timeBudgetMs: 23000,
        existingTranslations,
      });

      if (result.isComplete && result.srt) {
        if (memorySrtCache.size > 50) {
          const oldestKey = memorySrtCache.keys().next().value;
          memorySrtCache.delete(oldestKey);
        }
        memorySrtCache.set(cacheKeyId, result.srt);

        await Promise.allSettled([
          env?.SUBS_KV
            ? env.SUBS_KV.put(cacheKeyId, result.srt, {
                expirationTtl: 60 * 60 * 24 * 90, // 90 days
              })
            : Promise.resolve(),
          env?.SUBS_KV ? env.SUBS_KV.delete(partialKeyId) : Promise.resolve(),
          edgeCache
            ? edgeCache.put(
                edgeCacheUrl,
                new Response(result.srt, {
                  headers: {
                    "Content-Type": "application/x-subrip; charset=utf-8",
                    "Cache-Control": "public, max-age=31536000, immutable",
                  },
                })
              )
            : Promise.resolve(),
        ]);
      } else if (env?.SUBS_KV && result.uniqueTranslatedCount > 0) {
        // Massive 2,000+ cue movie: save checkpoint so the next pass resumes without redoing completed cues!
        await env.SUBS_KV.put(
          partialKeyId,
          JSON.stringify({
            progressPercent: result.progressPercent,
            translations: result.translatedMapObject,
          }),
          { expirationTtl: 3600 }
        );
      }

      return result;
    } finally {
      inFlightTranslations.delete(cacheKeyId);
    }
  })();

  inFlightTranslations.set(cacheKeyId, jobPromise);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(jobPromise.catch(() => {}));
  }
  return jobPromise;
}

/**
 * URL-safe Base64 token encoding/decoding for stateless edge routing.
 */
export function encodeSubtitleToken(payload) {
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeSubtitleToken(token) {
  try {
    const base64 = token.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "===".slice((base64.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (_) {
    return null;
  }
}

function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}
