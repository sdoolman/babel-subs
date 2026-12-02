/**
 * Direct TypeScript port of Nikse's SubtitleEdit (`libse`) core algorithms:
 * - `RemoveTextForHI.cs`: Hearing Impaired (HI/SDH) tag removal, speaker `NAME:` colon removal,
 *   dialogue dash normalization, all-uppercase sound-effect line removal, music symbol stripping,
 *   and interjection removal.
 * - `Utilities.cs` & `TextSplit.cs`: `RemoveLineBreaks`, `CanBreak`, `GetBreakCost`, and `AutoBreakLine`
 *   with Hebrew construct-state / preposition `NoBreakAfterList` rules.
 * - `Utilities.cs`: `FixRtlViaUnicodeChars` + Unicode RLM+RLE (`\u200F\u202B...\u200F\u202C`) injection
 *   for Stremio cross-platform subtitle players (libmpv, Android ExoPlayer, Web).
 */

import type { SrtCue } from "./types.ts";

const RLM = "\u200F";
const RLE = "\u202B";
const PDF = "\u202C";

const HI_DESCRIPTION_WORDS = new Set<string>([
  "breathes",
  "breathes deeply",
  "cackles",
  "cheers",
  "chitters",
  "chuckles",
  "clears throat",
  "coughs",
  "cries",
  "exclaims",
  "exhales",
  "explosion",
  "gasps",
  "giggles",
  "groans",
  "growls",
  "grunts",
  "inhales",
  "laughs",
  "moans",
  "mutters",
  "noise",
  "pants",
  "roars",
  "scoff",
  "scoffs",
  "screams",
  "screeches",
  "shouts",
  "shrieks",
  "sigh",
  "sighs",
  "sniffs",
  "snorts",
  "snores",
  "sobs",
  "stammers",
  "stutters",
  "thuds",
  "trumpets",
  "weeps",
  "whisper",
  "whispers",
  "whistles",
  "yells",
]);

const UPPERCASE_WHITELIST = new Set<string>([
  "I",
  "OK",
  "OKAY",
  "TV",
  "AI",
  "CIA",
  "FBI",
  "NSA",
  "DNA",
  "USA",
  "UK",
  "UN",
  "EU",
  "VIP",
  "CEO",
  "SOS",
  "NO",
  "YES",
  "STOP",
  "RUN",
  "HELP",
  "WAIT",
  "WHAT",
  "WHY",
  "HEY",
  "HI",
  "OH",
  "AH",
  "WOW",
  "MOM",
  "DAD",
]);

const CREDIT_PATTERNS: RegExp[] = [
  /subtitles?\s+by\b/i,
  /synced\s+(and\s+corrected\s+)?by/i,
  /corrected\s+by\b/i,
  /captions?\s+by\b/i,
  /transcribed\s+by\b/i,
  /encoded\s+by\b/i,
  /ripped\s+by\b/i,
  /resync\s+by\b/i,
  /opensubtitles\.org/i,
  /subdl\.com/i,
  /subscene\.com/i,
  /addic7ed\.com/i,
  /www\.podnapisi/i,
  /yts\.(mx|lt|am|ag)|yify/i,
  /support\s+us\s+and\s+become\s+vip/i,
  /advertise\s+your\s+product\s+or\s+brand/i,
  /please\s+rate\s+this\s+subtitle/i,
  /^https?:\/\/\S+$/i,
  /^www\.\S+\.\w+$/i,
];

const HEBREW_NO_BREAK_AFTER = new Set<string>([
  "את",
  "של",
  "על",
  "עם",
  "אל",
  "מן",
  "לא",
  "אין",
  "יש",
  "גם",
  "רק",
  "כל",
  "כמו",
  "בלי",
  "לפני",
  "אחרי",
  "נגד",
  "תחת",
  "בין",
  "ליד",
  "מול",
  "עבור",
  "בשביל",
  "בגלל",
  "למרות",
  "כדי",
  "שלא",
  "שאין",
  "הזה",
  "מר",
  "גברת",
  'ד"ר',
  "ד״ר",
  "פרופ'",
]);

const HEBREW_BREAK_BEFORE_WORDS = new Set<string>([
  "אבל",
  "אולם",
  "אלא",
  "אם",
  "אפילו",
  "אף",
  "אשר",
  "בגלל",
  "בזמן",
  "ברגע",
  "גם",
  "ואז",
  "ואילו",
  "כאשר",
  "כדי",
  "כי",
  "כיוון",
  "כל",
  "כמו",
  "למרות",
  "לפני",
  "מאז",
  "מפני",
  "משום",
  "עד",
  "פה",
  "שם",
]);

/**
 * Parse an SRT string into an array of subtitle cues.
 */
export function parseSrt(srtContent: string): SrtCue[] {
  if (!srtContent || typeof srtContent !== "string") return [];
  const normalized = srtContent
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");

  const blocks = normalized.split(/\n{2,}/);
  const cues: SrtCue[] = [];

  for (const rawBlock of blocks) {
    const lines = rawBlock.trim().split("\n");
    if (lines.length < 2) continue;

    let timeLineIdx = 0;
    if (!lines[0].includes("-->") && lines[1] && lines[1].includes("-->")) {
      timeLineIdx = 1;
    } else if (!lines[0].includes("-->")) {
      continue;
    }

    const timeLine = lines[timeLineIdx].trim();
    const match = timeLine.match(
      /(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})/
    );
    if (!match) continue;

    const startTime = normalizeTimestamp(match[1]);
    const endTime = normalizeTimestamp(match[2]);
    const text = lines
      .slice(timeLineIdx + 1)
      .join("\n")
      .trim();

    if (!text) continue;

    cues.push({
      index: cues.length + 1,
      startTime,
      endTime,
      startMs: timestampToMs(startTime),
      endMs: timestampToMs(endTime),
      text,
    });
  }

  return cues;
}

function normalizeTimestamp(ts: string): string {
  const [hms, ms = "000"] = ts.replace(".", ",").split(",");
  const parts = hms.split(":");
  const hh = (parts[0] || "00").padStart(2, "0");
  const mm = (parts[1] || "00").padStart(2, "0");
  const ss = (parts[2] || "00").padStart(2, "0");
  const mmm = ms.padEnd(3, "0").slice(0, 3);
  return `${hh}:${mm}:${ss},${mmm}`;
}

export function timestampToMs(ts: string): number {
  const [hms, ms] = ts.split(",");
  const [hh, mm, ss] = hms.split(":").map(Number);
  return (hh * 3600 + mm * 60 + ss) * 1000 + Number(ms || 0);
}

/**
 * Serialize cues back into standard SubRip (.srt) format.
 */
export function serializeSrt(
  cues: Array<{ startTime: string; endTime: string; text: string }>
): string {
  const out: string[] = [];
  let idx = 1;
  for (const cue of cues) {
    const text = (cue.text || "").trim();
    if (!text) continue;
    out.push(`${idx}\r\n${cue.startTime} --> ${cue.endTime}\r\n${text}`);
    idx++;
  }
  return out.join("\r\n\r\n") + "\r\n";
}

/**
 * Strip HTML tags (`<i>`, `<b>`, `<font...>`, ASSA `{\an8}`).
 */
export function removeHtmlTags(text: string, alsoRemoveAssa = true): string {
  if (!text) return "";
  let s = text;
  if (alsoRemoveAssa) {
    s = s.replace(/\{\\[^}]*\}/g, "");
  }
  return s.replace(/<\/?[a-zA-Z][^>]*>/g, "");
}

function isAllUppercase(text: string): boolean {
  const clean = removeHtmlTags(text, true).trim();
  if (!clean) return false;
  let hasLetters = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch >= "a" && ch <= "z") return false;
    if (ch >= "A" && ch <= "Z") hasLetters = true;
  }
  return hasLetters;
}

function isHiDescription(text: string): boolean {
  const clean = text
    .replace(/^[(\[{?\s-]+|[)\]}?\s-]+$/g, "")
    .toLowerCase()
    .trim();
  if (!clean) return false;
  return (
    HI_DESCRIPTION_WORDS.has(clean) ||
    clean.startsWith("engine ") ||
    clean.endsWith(" on tv") ||
    clean.endsWith(" on radio") ||
    clean.endsWith(" over intercom") ||
    clean.endsWith(" shatters") ||
    (clean.endsWith("ing") && !/[.?!]/.test(clean) && clean.split(/\s+/).length <= 3)
  );
}

function findMatchingEndTag(
  text: string,
  start: number,
  startTag: string,
  endTag: string
): number {
  if (startTag === endTag) {
    return text.indexOf(endTag, start + startTag.length);
  }
  const baseEndTag = endTag.endsWith(":") && endTag.length > 1 ? endTag.slice(0, -1) : endTag;
  let depth = 1;
  let i = start + startTag.length;
  while (i < text.length) {
    if (text.startsWith(startTag, i)) {
      depth++;
      i += startTag.length;
      continue;
    }
    if (text.startsWith(baseEndTag, i)) {
      depth--;
      if (depth === 0) {
        if (endTag.endsWith(":") && !text.startsWith(endTag, i)) {
          return -1;
        }
        return i;
      }
      i += baseEndTag.length;
      continue;
    }
    i++;
  }
  return -1;
}

export function removeTextBetweenTags(startTag: string, endTag: string, text: string): string {
  let s = text.trim();
  let start = s.indexOf(startTag);
  while (start >= 0 && s.length - start - startTag.length >= endTag.length) {
    const end = findMatchingEndTag(s, start, startTag, endTag);
    if (end < 0) break;

    s = s.slice(0, start) + s.slice(end + endTag.length);
    if (
      start > 3 &&
      s.length - start > 1 &&
      s[start] === ":" &&
      s[start - 1] === " " &&
      ".?!".includes(s[start - 2])
    ) {
      s = s.slice(0, start - 1) + s.slice(start + 1);
    } else if (start === 0 && s.length > 0 && s[0] === ":") {
      s = s.slice(1).trimStart();
    }
    start = s.indexOf(startTag);
  }
  return s.replace(/ {2,}/g, " ").trim();
}

function isInsideBrackets(text: string, targetIndex: number): boolean {
  const openParen = text.lastIndexOf("(", targetIndex - 1);
  if (openParen >= 0 && text.indexOf(")", openParen) > targetIndex) return true;
  const openSquare = text.lastIndexOf("[", targetIndex - 1);
  if (openSquare >= 0 && text.indexOf("]", openSquare) > targetIndex) return true;
  return false;
}

const NARRATOR_SKIP_WORDS: string[] = [
  "choose",
  "example",
  "following",
  "follows",
  "include",
  "including",
  "listen",
  "like",
  "mean",
  "means",
  "message",
  "mission",
  "note",
  "order",
  "question",
  "remember",
  "rule",
  "said",
  "say",
  "saying",
  "says",
  "secret",
  "step",
  "tell",
  "telling",
  "tells",
  "that",
  "the",
  "these",
  "thing",
  "things",
  "this",
  "those",
  "truth",
  "word",
  "words",
  "wrote",
];

function shouldRemoveNarrator(pre: string): boolean {
  const clean = removeHtmlTags(pre, true).replace(/^[\s\-–—"'`]+/, "").trim();
  if (!clean || clean.length > 30) return false;
  if (/https?|www\./i.test(clean)) return false;
  if (/[?!;,"]/.test(clean)) return false;

  const lower = clean.toLowerCase();
  const words = lower.split(/\s+/);
  if (words.length > 3) return false;

  for (const w of words) {
    if (NARRATOR_SKIP_WORDS.includes(w)) return false;
  }

  const isUpper = isAllUppercase(clean);
  const isTitleCase = words.every(
    (w) => /^[A-Z][a-z0-9.#-]*$/.test(w) || /^(mr|mrs|ms|dr|prof|capt|lt|sgt|gen)\.?$/i.test(w)
  );
  return isUpper || isTitleCase || isHiDescription(clean);
}

/**
 * Port of SubtitleEdit's `RemoveColon` (`RemoveTextForHI.cs`).
 */
export function removeSpeakerColons(text: string): string {
  if (!text || !text.includes(":")) return text;

  const lines = text.split("\n");
  const processedLines: string[] = [];
  let namesRemovedCount = 0;
  const removedOnLine: boolean[] = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    let lineHadSpeakerRemoved = false;

    line = line.replace(
      /([.?!]["']?\s+)(?:-\s*)?([A-Z][A-Z0-9\s.#-]{1,22}):\s+/g,
      (match: string, punct: string, speaker: string) => {
        if (shouldRemoveNarrator(speaker)) {
          namesRemovedCount++;
          lineHadSpeakerRemoved = true;
          return `${punct}\n- `;
        }
        return match;
      }
    );

    const subLines = line.split("\n");
    for (let sub of subLines) {
      sub = sub.trim();
      const colonIdx = sub.indexOf(":");
      if (colonIdx > 0 && !isInsideBrackets(sub, colonIdx)) {
        const beforeChar = sub[colonIdx - 1];
        const afterChar = sub[colonIdx + 1] || "";
        const isBetweenNumbers = /\d/.test(beforeChar) && /\d/.test(afterChar);

        if (!isBetweenNumbers) {
          const pre = sub.slice(0, colonIdx);
          const post = sub.slice(colonIdx + 1).trim();

          if (!post && isAllUppercase(pre) && shouldRemoveNarrator(pre)) {
            namesRemovedCount++;
            lineHadSpeakerRemoved = true;
            continue;
          }

          if (post && shouldRemoveNarrator(pre)) {
            const hadLeadingDash = /^\s*(?:<[^>]+>\s*)*[-–—]/.test(pre);
            namesRemovedCount++;
            lineHadSpeakerRemoved = true;
            const capPost = post.replace(/^([a-z])/, (m) => m.toUpperCase());
            sub = hadLeadingDash ? `- ${capPost}` : capPost;
          }
        }
      }
      if (sub) {
        processedLines.push(sub);
        removedOnLine.push(lineHadSpeakerRemoved);
      }
    }
  }

  if (processedLines.length === 0) return "";

  if (processedLines.length === 2 && namesRemovedCount >= 1) {
    const l0Clean = removeHtmlTags(processedLines[0], true).replace(/["']+$/, "").trim();
    const l1Clean = removeHtmlTags(processedLines[1], true).trim();
    const l0EndsSentence = l0Clean.length > 0 && /[.?!…—-]$/.test(l0Clean);
    const bothHadSpeakers = removedOnLine[0] && removedOnLine[1];
    const secondHadSpeaker = removedOnLine[1] && l0EndsSentence;
    const secondHasDash = /^[-–—]/.test(l1Clean);

    if (bothHadSpeakers || secondHadSpeaker || (removedOnLine[0] && secondHasDash && l0EndsSentence)) {
      if (!/^(\s*<[^>]+>)*\s*-\s/.test(processedLines[0])) {
        processedLines[0] = `- ${processedLines[0].replace(/^[-–—]\s*/, "")}`;
      }
      if (!/^(\s*<[^>]+>)*\s*-\s/.test(processedLines[1])) {
        processedLines[1] = `- ${processedLines[1].replace(/^[-–—]\s*/, "")}`;
      }
    }
  }

  if (processedLines.length === 1) {
    processedLines[0] = processedLines[0].replace(/^(\s*<[^>]+>)*\s*[-–—]\s+/, "$1");
  }

  return processedLines.join("\n").trim();
}

/**
 * Port of SubtitleEdit's `RemoveTextFromHearImpaired` (`RemoveTextForHI.cs`).
 */
export function cleanCueForTranslation(input: string): string {
  if (!input) return "";

  for (const rx of CREDIT_PATTERNS) {
    if (rx.test(input)) return "";
  }

  let text = input
    .replace(/\u00A0/g, " ")
    .replace(/\u2010/g, "-")
    .replace(/\{\\[^}]*\}/g, "");

  text = removeHtmlTags(text, true);

  const rawLines = text.split("\n");
  const nonMusicLines = rawLines.filter((line) => {
    const t = line.trim();
    if (!t) return false;
    if (/[♪♫]/.test(t)) return false;
    if (/^#.*#$/.test(t)) return false;
    return true;
  });
  if (nonMusicLines.length === 0) return "";
  text = nonMusicLines.join("\n");

  text = removeTextBetweenTags("[", "]:", text);
  text = removeTextBetweenTags("[", "]", text);
  text = removeTextBetweenTags("{", "}:", text);
  text = removeTextBetweenTags("{", "}", text);
  text = removeTextBetweenTags("(", "):", text);
  text = removeTextBetweenTags("(", ")", text);

  text = text.replace(/\[[^\]]*\]/gs, "").replace(/\([^)]*\)/gs, "");

  if (!text.trim()) return "";

  const linesForDash = text.split("\n");
  if (linesForDash.length >= 2) {
    for (let i = 0; i < linesForDash.length; i++) {
      linesForDash[i] = linesForDash[i].replace(/^\s*[–—]\s*/, "- ");
    }
    text = linesForDash.join("\n");
  }

  text = removeSpeakerColons(text);
  if (!text.trim()) return "";

  const remainingLines: string[] = [];
  for (let line of text.split("\n")) {
    line = line.replace(/ {2,}/g, " ").trim();
    if (!line || line === "-" || line === "--") continue;

    if (isAllUppercase(line)) {
      const bare = line.replace(/^[-\s"'‘“]+|[.!?:,;"'’”\s-]+$/g, "").trim();
      const isWhitelisted = bare.length <= 1 || UPPERCASE_WHITELIST.has(bare);
      const isShoutingDialogue =
        (line.endsWith("!") || line.endsWith("?")) &&
        !isHiDescription(bare) &&
        /\b(I|YOU|WE|HE|SHE|THEY|IT|NO|DON'T|STOP|GET|GO|WHAT|WHERE|WHO|WHY|HOW)\b/.test(bare);
      if (!isWhitelisted && !isShoutingDialogue) {
        continue;
      }
    }

    if (isHiDescription(line)) continue;

    remainingLines.push(line);
  }

  if (remainingLines.length === 0) return "";

  if (remainingLines.length === 1) {
    remainingLines[0] = remainingLines[0].replace(/^-\s+/, "").trim();
  }

  if (remainingLines.length >= 2) {
    const isMultiSpeakerDialog =
      remainingLines.slice(1).some((l) => /^-\s/.test(l)) ||
      (remainingLines[0].startsWith("- ") && remainingLines[1].startsWith("- "));

    if (isMultiSpeakerDialog) {
      return remainingLines
        .map((l) => (l.startsWith("-") ? `- ${l.replace(/^-\s*/, "")}` : l))
        .join("\n")
        .trim();
    } else {
      return remainingLines.join(" ").replace(/ {2,}/g, " ").trim();
    }
  }

  return remainingLines[0].trim();
}

/**
 * Port of SubtitleEdit's `CanBreak` tailored for Hebrew syntax.
 */
export function canBreakHebrew(text: string, spaceIndex: number): boolean {
  if (spaceIndex <= 0 || spaceIndex >= text.length - 1) return false;
  if (text[spaceIndex] !== " ") return false;

  const head = text.slice(0, spaceIndex).trim();
  const tail = text.slice(spaceIndex + 1).trim();
  if (!head || !tail) return false;

  if (head.length <= 1 || tail.length <= 1) return false;

  const lastSpaceInHead = head.lastIndexOf(" ");
  const lastWordRaw = lastSpaceInHead >= 0 ? head.slice(lastSpaceInHead + 1) : head;
  const lastWordClean = lastWordRaw.replace(/^["'״׳(\[-]+/, "");

  if (/[,.;:?!…—–]$/.test(lastWordClean)) {
    if (/^(מר|גב|דר|פרופ)\.$/.test(lastWordClean)) return false;
    return true;
  }

  if (HEBREW_NO_BREAK_AFTER.has(lastWordClean)) {
    return false;
  }
  if (
    lastWordClean.length >= 3 &&
    /^[ושכבלמה]/.test(lastWordClean) &&
    HEBREW_NO_BREAK_AFTER.has(lastWordClean.slice(1))
  ) {
    return false;
  }

  const firstWordInTail = tail.split(" ")[0];
  if (/^\d+$/.test(lastWordClean) && /^(\d+|%|דולר|שקל|ש"ח|ש״ח|שנים|שעות|דקות)/.test(firstWordInTail)) {
    return false;
  }

  return true;
}

function getHebrewBreakCost(text: string, spaceIndex: number): number {
  const l1 = text.slice(0, spaceIndex).trim();
  const l2 = text.slice(spaceIndex + 1).trim();

  const avg = (l1.length + l2.length) / 2;
  const lengthDiffCost = (l1.length - avg) ** 2 + (l2.length - avg) ** 2;

  let bonus = 0;

  if (!canBreakHebrew(text, spaceIndex)) {
    bonus += 1000000;
  }

  if (l2.startsWith("- ") || l2.startsWith("– ")) {
    bonus -= 180;
  }

  const l1Trimmed = l1.replace(/["'״׳)\]]+$/, "");
  const lastChar = l1Trimmed[l1Trimmed.length - 1] || "";

  if (".?!…".includes(lastChar)) {
    const isDecimal =
      lastChar === "." &&
      l1Trimmed.length >= 2 &&
      /\d/.test(l1Trimmed[l1Trimmed.length - 2]) &&
      /^\d/.test(l2);
    if (!isDecimal) {
      bonus -= 160;
    }
  } else if (",;:—–".includes(lastChar)) {
    bonus -= 110;
  }

  const firstWordInL2 = l2.split(" ")[0].replace(/^["'״׳]+/, "");
  if (HEBREW_BREAK_BEFORE_WORDS.has(firstWordInL2)) {
    bonus -= 75;
  } else if (firstWordInL2.length >= 3 && /^[וש]/.test(firstWordInL2)) {
    bonus -= 15;
  }

  if (l2.length >= l1.length && l2.length - l1.length <= 8) {
    bonus -= 6;
  }

  return lengthDiffCost + bonus;
}

/**
 * Port of SubtitleEdit's `AutoBreakLine` tailored for Hebrew.
 */
export function autoBreakHebrewLine(input: string, singleLineMaxLength = 42): string {
  if (!input || input.length < 3) return input || "";

  const text = input.replace(/\u00A0/g, " ").trim();
  const lines = text
    .split("\n")
    .map((l) => l.replace(/ {2,}/g, " ").trim())
    .filter(Boolean);

  if (lines.length === 0) return "";

  if (lines.length === 2) {
    const l0 = lines[0];
    const l1 = lines[1];
    if ((l0.startsWith("-") && l1.startsWith("-")) || l1.startsWith("- ") || l1.startsWith("-")) {
      const normalizedL0 = l0.startsWith("-") ? `- ${l0.replace(/^-\s*/, "")}` : `- ${l0}`;
      const normalizedL1 = `- ${l1.replace(/^-\s*/, "")}`;
      return `${normalizedL0}\n${normalizedL1}`;
    }
  }

  const collapsed = lines.join(" ").replace(/ {2,}/g, " ").trim();

  const dialogSplitMatch = collapsed.match(/^(.+?[.?!…]["'״׳]?)\s+-\s+(.+)$/);
  if (dialogSplitMatch) {
    const speaker1 = dialogSplitMatch[1].startsWith("-")
      ? `- ${dialogSplitMatch[1].replace(/^-\s*/, "")}`
      : `- ${dialogSplitMatch[1]}`;
    const speaker2 = `- ${dialogSplitMatch[2].replace(/^-\s*/, "")}`;
    return `${speaker1}\n${speaker2}`;
  }

  if (collapsed.length <= singleLineMaxLength || !collapsed.includes(" ")) {
    return collapsed;
  }

  let bestSplit: string | null = null;
  let bestCost = Infinity;

  let bestValidLengthSplit: string | null = null;
  let bestValidLengthCost = Infinity;

  for (let i = 1; i < collapsed.length - 1; i++) {
    if (collapsed[i] !== " ") continue;

    const l1 = collapsed.slice(0, i).trim();
    const l2 = collapsed.slice(i + 1).trim();
    const cost = getHebrewBreakCost(collapsed, i);

    if (l1.length <= singleLineMaxLength && l2.length <= singleLineMaxLength) {
      if (cost < bestValidLengthCost) {
        bestValidLengthCost = cost;
        bestValidLengthSplit = `${l1}\n${l2}`;
      }
    }

    if (cost < bestCost) {
      bestCost = cost;
      bestSplit = `${l1}\n${l2}`;
    }
  }

  return bestValidLengthSplit || bestSplit || collapsed;
}

/**
 * Fix Hebrew RTL BiDi punctuation rendering across all Stremio players (ExoPlayer, libmpv, Web).
 * Wraps every Hebrew line in RLM + RLE ... RLM + PDF (`\u200F\u202B...\u200F\u202C`).
 */
export function fixHebrewRtlPunctuation(input: string): string {
  if (!input) return "";

  const clean = input.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "");

  return clean
    .split("\n")
    .map((rawLine) => {
      let line = rawLine.trim();
      if (!line) return "";

      if (!/[\u0590-\u06FF\u0750-\u077F]/.test(line)) {
        return line;
      }

      if (line.startsWith("-") && !line.startsWith("- ") && !line.startsWith("--")) {
        line = `- ${line.slice(1).trimStart()}`;
      }

      return `${RLM}${RLE}${line}${RLM}${PDF}`;
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Full post-processing pipeline applied to every translated Hebrew cue.
 */
export function postProcessHebrewCue(hebrewText: string, singleLineMaxLength = 42): string {
  if (!hebrewText) return "";

  let s = removeHtmlTags(hebrewText, true)
    .replace(/\[[^\]]*\]/g, "")
    .replace(/^\s*\d+\s*[.):-]\s*/, "")
    .trim();

  if (!s) return "";

  s = autoBreakHebrewLine(s, singleLineMaxLength);
  s = fixHebrewRtlPunctuation(s);
  return s;
}
