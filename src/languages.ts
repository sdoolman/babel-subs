/**
 * Target Language Registry (`src/languages.ts`)
 *
 * Keeps Hebrew (`heb`) as the first-class default (with custom SubtitleEdit Hebrew line-breaking
 * and full Unicode RLM+RLE RTL embedding) while allowing any self-hoster to switch `TARGET_LANG`
 * in `wrangler.toml` to any ISO-639-2 language code (e.g., `ara`, `spa`, `rus`, `fra`, `deu`, `por`).
 */

export interface LanguageProfile {
  /** 3-letter ISO-639-2 code expected by Stremio (`heb`, `ara`, `spa`, etc.) */
  code: string;
  /** Human-readable name used in the LLM system prompt */
  promptName: string;
  /** Whether the language uses Right-to-Left script (Hebrew, Arabic, Persian) */
  isRtl: boolean;
  /** Localized status banner builder for uncached translations */
  buildStatusText(progressPercent: number, stepBadge: string): string;
}

const PROFILES: Record<string, LanguageProfile> = {
  heb: {
    code: "heb",
    promptName: "natural spoken Israeli Hebrew",
    isRtl: true,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ מתרגם סרט ארוך לעברית (${progress}%${stepBadge})...\nהמתן 25 שניות לפני מעבר לשורה הבאה.`
        : `⏳ מתרגם כתוביות לעברית${stepBadge ? ` (${stepBadge.replace(/^\s*•\s*/, "")})` : ""}...\nהמתן 30 שניות לפני מעבר לשורה הבאה.`,
  },
  ara: {
    code: "ara",
    promptName: "natural spoken Arabic",
    isRtl: true,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ جاري ترجمة الفيلم للعربية (${progress}%${stepBadge})...\nانتظر 25 ثانية ثم اختر الترجمة التالية.`
        : `⏳ جاري ترجمة الترجمة للعربية${stepBadge ? ` (${stepBadge.replace(/^\s*•\s*/, "")})` : ""}...\nانتظر 30 ثانية ثم اختر الترجمة التالية.`,
  },
  spa: {
    code: "spa",
    promptName: "natural spoken Spanish",
    isRtl: false,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ Translating to Spanish (${progress}%${stepBadge})...\nWait 25s, then select the next Reload track.`
        : `⏳ Translating subtitles to Spanish${stepBadge}...\nWait 30s, then select the next Reload track.`,
  },
  fra: {
    code: "fra",
    promptName: "natural spoken French",
    isRtl: false,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ Translating to French (${progress}%${stepBadge})...\nWait 25s, then select the next Reload track.`
        : `⏳ Translating subtitles to French${stepBadge}...\nWait 30s, then select the next Reload track.`,
  },
  rus: {
    code: "rus",
    promptName: "natural spoken Russian",
    isRtl: false,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ Перевод субтитров (${progress}%${stepBadge})...\nПодождите 25 сек. и выберите следующую дорожку.`
        : `⏳ Перевод субтитров на русский${stepBadge}...\nПодождите 30 сек. и выберите следующую дорожку.`,
  },
  deu: {
    code: "deu",
    promptName: "natural spoken German",
    isRtl: false,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ Translating to German (${progress}%${stepBadge})...\nWait 25s, then select the next Reload track.`
        : `⏳ Translating subtitles to German${stepBadge}...\nWait 30s, then select the next Reload track.`,
  },
  por: {
    code: "por",
    promptName: "natural spoken Portuguese",
    isRtl: false,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ Translating to Portuguese (${progress}%${stepBadge})...\nWait 25s, then select the next Reload track.`
        : `⏳ Translating subtitles to Portuguese${stepBadge}...\nWait 30s, then select the next Reload track.`,
  },
  ita: {
    code: "ita",
    promptName: "natural spoken Italian",
    isRtl: false,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ Translating to Italian (${progress}%${stepBadge})...\nWait 25s, then select the next Reload track.`
        : `⏳ Translating subtitles to Italian${stepBadge}...\nWait 30s, then select the next Reload track.`,
  },
  tur: {
    code: "tur",
    promptName: "natural spoken Turkish",
    isRtl: false,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ Translating to Turkish (${progress}%${stepBadge})...\nWait 25s, then select the next Reload track.`
        : `⏳ Translating subtitles to Turkish${stepBadge}...\nWait 30s, then select the next Reload track.`,
  },
};

const ALIASES: Record<string, string> = {
  he: "heb",
  iw: "heb",
  hebrew: "heb",
  ar: "ara",
  arabic: "ara",
  es: "spa",
  spanish: "spa",
  fr: "fra",
  french: "fra",
  ru: "rus",
  russian: "rus",
  de: "deu",
  german: "deu",
  pt: "por",
  portuguese: "por",
  it: "ita",
  italian: "ita",
  tr: "tur",
  turkish: "tur",
};

/**
 * Resolve `TARGET_LANG` env var (defaults to `"heb"`) into a `LanguageProfile`.
 * Supports any built-in profile or arbitrary 3-letter ISO-639-2 code.
 */
export function getLanguageProfile(rawLang?: string): LanguageProfile {
  const normalized = (rawLang || "heb").trim().toLowerCase();
  const code = ALIASES[normalized] || normalized || "heb";

  if (PROFILES[code]) {
    return PROFILES[code];
  }

  return {
    code,
    promptName: `natural spoken ${code.toUpperCase()}`,
    isRtl: false,
    buildStatusText: (progress, stepBadge) =>
      progress > 0 && progress < 100
        ? `⏳ Translating subtitles (${progress}%${stepBadge})...\nWait 25s, then select the next Reload track.`
        : `⏳ Translating subtitles${stepBadge}...\nWait 30s, then select the next Reload track.`,
  };
}
