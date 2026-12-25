/**
 * The languages a video can be said to be spoken in, as hints for the transcriber.
 * The page uses this file too (served at /lib/languages.js).
 */

/** The most languages one video can be given. */
export const MAX_SPOKEN = 3;

/** The languages the page offers, as ISO-639-1 codes. All of them have a Gemini locale below. */
export const SPOKEN_LANGUAGES = [
  "ar", "bn", "zh", "nl", "en", "tl", "fr", "de", "el", "he", "hi", "id", "it", "ja", "ko", "ms", "fa",
  "pl", "pt", "ru", "es", "sw", "sv", "th", "tr", "uk", "vi",
];

// The locales Gemini's transcription lists as supported: https://ai.google.dev/gemini-api/docs/transcribe#supported-languages
// Tamil and Urdu, for example, are not among them.
const GEMINI_LOCALES = {
  af: "af-ZA", am: "am-ET", ar: "ar-EG", as: "as-IN", az: "az-AZ", be: "be-BY", bg: "bg-BG", bn: "bn-BD", bs: "bs-BA",
  ca: "ca-ES", cs: "cs-CZ", da: "da-DK", de: "de-DE", el: "el-GR", en: "en-US", es: "es-419", et: "et-EE", fa: "fa-IR",
  fi: "fi-FI", fr: "fr-FR", gl: "gl-ES", gu: "gu-IN", ha: "ha-NG", he: "he-IL", hi: "hi-IN", hr: "hr-HR", hu: "hu-HU",
  hy: "hy-AM", id: "id-ID", is: "is-IS", it: "it-IT", ja: "ja-JP", jv: "jv-ID", ka: "ka-GE", kk: "kk-KZ", km: "km-KH",
  kn: "kn-IN", ko: "ko-KR", ky: "ky-KG", ln: "ln-CD", lt: "lt-LT", lv: "lv-LV", mk: "mk-MK", ml: "ml-IN", mn: "mn-MN",
  mr: "mr-IN", ms: "ms-MY", mt: "mt-MT", my: "my-MM", ne: "ne-NP", nl: "nl-NL", no: "nb-NO", or: "or-IN", pa: "pa-IN",
  pl: "pl-PL", pt: "pt-BR", ro: "ro-RO", ru: "ru-RU", sd: "sd-Arab-IN", sk: "sk-SK", sl: "sl-SI", sr: "sr-RS",
  sv: "sv-SE", sw: "sw-KE", te: "te-IN", tg: "tg-TJ", th: "th-TH", tl: "fil-PH", tr: "tr-TR", uk: "uk-UA", uz: "uz-UZ",
  vi: "vi-VN", zh: "cmn-Hans-CN",
};

/**
 * Gemini's locales for ISO-639-1 codes. Empty (detect automatically) if any of
 * them isn't supported: a partial list would steer it away from the missing one.
 */
export function geminiLocales(codes) {
  const locales = codes.map((code) => GEMINI_LOCALES[code]);
  return locales.every(Boolean) ? locales : [];
}

const names = new Intl.DisplayNames("en", { type: "language" });
export const languageName = (code) => names.of(code);

/** ["en", "tl"] -> "English and Filipino", or null for none. */
export const languageNames = (codes) =>
  codes.length ? new Intl.ListFormat("en", { type: "conjunction" }).format(codes.map(languageName)) : null;

/**
 * The spoken languages from a request body: an ISO-639-1 code, a list of them, or nothing.
 * @returns {string[]} lowercase codes without duplicates, empty to detect automatically
 */
export function readSpokenLanguages(value) {
  const list = value == null ? [] : Array.isArray(value) ? value : [value];
  if (!list.every((code) => typeof code === "string" && /^[a-z]{2}$/i.test(code))) {
    throw Object.assign(new Error('`sourceLanguage` must be an ISO-639-1 code, e.g. "es", or a list of them, e.g. ["en", "tl"]'), { status: 400 });
  }
  const codes = [...new Set(list.map((code) => code.toLowerCase()))];
  if (codes.length > MAX_SPOKEN) throw Object.assign(new Error(`\`sourceLanguage\` can list at most ${MAX_SPOKEN} languages`), { status: 400 });
  return codes;
}
