/**
 * The languages the server writes a surface's own words in: the Letter's
 * title, done line and source line, and the fixed line Sarah says when a
 * surface is showing. The desktop sends one with each voice turn; anything
 * else, or nothing, is English. The draft itself is never translated, and
 * button labels stay English: the desktop translates those.
 */
export const SURFACE_LANGUAGES = ['en', 'fa', 'ar'] as const;

export type SurfaceLanguage = (typeof SURFACE_LANGUAGES)[number];

/** The request's language, or English for anything unknown or missing. */
export function surfaceLanguage(value: unknown): SurfaceLanguage {
  return SURFACE_LANGUAGES.find((language) => language === value) ?? 'en';
}

/**
 * Wraps text that reads left to right (an address, a host) in a
 * left-to-right isolate (U+2066 … U+2069), so it keeps its own order inside
 * a right-to-left line and doesn't pull the words around it out of place.
 * Not a first strong isolate: an address like "علي@evil.co" would then take
 * its direction from the Arabic and read backwards.
 */
export function isolate(text: string): string {
  return `\u2066${text}\u2069`;
}

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

function localDigits(value: number, digits: string): string {
  return String(value).replace(/\d/g, (digit) => digits[Number(digit)]);
}

/** The Letter's own words in one language. `who` and addresses come in as is. */
export interface LetterCopy {
  /** "ali@x.co", or "ali@x.co and 2 others". */
  recipients(first: string, others: number): string;
  /** The fallback title while it waits. */
  sendTo(who: string): string;
  /** The headline once it's sent. */
  sentTo(who: string): string;
  /** The source line, longest first; the caller takes the first that fits. */
  sourceLabels(address: string | undefined, host: string | undefined): string[];
}

const ENGLISH: LetterCopy = {
  recipients: (first, others) =>
    others ? `${first} and ${others} ${others === 1 ? 'other' : 'others'}` : first,
  sendTo: (who) => `Send to ${who}?`,
  sentTo: (who) => `Sent to ${who}`,
  sourceLabels: (address, host = 'the page') => {
    const readFrom = `Read from ${host}`;
    if (!address) return [readFrom];
    return [`From ${address} · read from ${host}`, `From ${address}`, readFrom];
  },
};

const PERSIAN: LetterCopy = {
  recipients: (first, others) => {
    if (!others) return isolate(first);
    const count = others === 1 ? 'یک' : localDigits(others, PERSIAN_DIGITS);
    return `${isolate(first)} و ${count} نفر دیگر`;
  },
  sendTo: (who) => `ارسال به ${who}؟`,
  sentTo: (who) => `به ${who} ارسال شد`,
  sourceLabels: (address, host) => {
    const readFrom = `خوانده‌شده از ${host ? isolate(host) : 'صفحه'}`;
    if (!address) return [readFrom];
    const from = `از ${isolate(address)}`;
    return [`${from} · ${readFrom}`, from, readFrom];
  },
};

/**
 * "Others" after an Arabic count, by its last two digits: 3 to 10 take the
 * plural (٣ أشخاص آخرين), 11 to 99 the singular accusative (٢٤٩ شخصًا آخر),
 * and a round hundred, 101 or 102 the singular genitive (١٠٠ شخص آخر).
 */
function arabicOthers(count: number): string {
  const lastTwo = count % 100;
  if (lastTwo >= 3 && lastTwo <= 10) return 'أشخاص آخرين';
  if (lastTwo >= 11) return 'شخصًا آخر';
  return 'شخص آخر';
}

const ARABIC: LetterCopy = {
  recipients: (first, others) => {
    if (!others) return isolate(first);
    if (others === 1) return `${isolate(first)} وشخص آخر`;
    if (others === 2) return `${isolate(first)} وشخصين آخرين`;
    return `${isolate(first)} و${localDigits(others, ARABIC_DIGITS)} ${arabicOthers(others)}`;
  },
  sendTo: (who) => `إرسال إلى ${who}؟`,
  sentTo: (who) => `تم الإرسال إلى ${who}`,
  sourceLabels: (address, host) => {
    const readFrom = `مأخوذة من ${host ? isolate(host) : 'الصفحة'}`;
    if (!address) return [readFrom];
    const from = `من ${isolate(address)}`;
    return [`${from} · ${readFrom}`, from, readFrom];
  },
};

export const LETTER_COPY: Record<SurfaceLanguage, LetterCopy> = {
  en: ENGLISH,
  fa: PERSIAN,
  ar: ARABIC,
};

/** What Sarah says while a surface is showing, instead of reading it out. */
export const SURFACE_SPOKEN: Record<
  SurfaceLanguage,
  { draftConfirm: string; confirm: string; showing: string }
> = {
  en: {
    draftConfirm: "Here's the draft. Send it?",
    confirm: "It's on your screen. Should I go ahead?",
    showing: "It's on your screen.",
  },
  fa: {
    draftConfirm: 'پیش‌نویس آماده است. بفرستمش؟',
    confirm: 'روی صفحه‌تان است. ادامه بدهم؟',
    showing: 'روی صفحه‌تان است.',
  },
  ar: {
    draftConfirm: 'هذه هي المسودة. هل أرسلها؟',
    confirm: 'إنها معروضة على شاشتك. هل أتابع؟',
    showing: 'إنها معروضة على شاشتك.',
  },
};
