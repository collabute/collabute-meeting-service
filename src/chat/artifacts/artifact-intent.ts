/**
 * Does the message ask for a file (PDF, Word doc, HTML page, image)? Routes
 * the turn to the `artifact` intent so createArtifact is in the warm-start set
 * and the run gets stream timeouts long enough to generate it.
 */

const FILE_FORMAT =
  /\b(?:pdf|docx|word (?:doc|document|file)|ms word|html (?:page|file|doc|report|version))\b/i;
// "the summary as a PDF", "export it to docx" — but not "summarize this PDF".
const AS_FILE_FORMAT =
  /\b(?:as|into|to|in)\s+(?:a\s+|an\s+)?(?:pdf|docx|word (?:doc|document|file)|html (?:page|file))\b/i;

const CREATE_VERB =
  /\b(?:make|create|generate|build|write|draft|design|draw|render|produce|prepare|turn|convert|export|save|put|give me|mock ?up)\b/i;

// Deliverables that only mean a file when the user also asks to make one.
const DELIVERABLE =
  /\b(?:one[- ]pager|single[- ]page|web ?page|landing page|brochure|flyer|poster|handout|cheat ?sheet|printable|downloadable|infographic|image|picture|illustration|logo|banner|cover art|thumbnail|graphic)\b/i;

// Persian and Arabic. \b does not work with Arabic script, so no word boundaries.
const RTL_FILE_FORMAT = /پی[\u200c ]?دی[\u200c ]?اف|فایل ورد|سند ورد|ملف (?:وورد|pdf)|بي دي اف/i;
const RTL_CREATE_VERB =
  /بساز|درست کن|تهیه کن|ایجاد کن|طراحی کن|بکش|تولید کن|أنشئ|انشئ|اصنع|اعمل|صمم|ارسم|جهز/;
const RTL_DELIVERABLE = /تصویر|عکس|پوستر|بروشور|لوگو|فایل|سند|صورة|ملصق|شعار|ملف|مستند|كتيب/;

// Nouns that may or may not mean a file: "make a document of this meeting" is
// one, "write a report on churn" may only want an answer in chat. The intent
// classifier decides these.
const MAYBE_FILE =
  /\b(?:docs?|documents?|reports?|files?|memos?|proposals?|write-?ups?|decks?|slides?|presentations?|spreadsheets?|resumes?|cvs?|letters?|contracts?|invoices?)\b/i;
const RTL_MAYBE_FILE = /گزارش|نامه|ارائه|اسلاید|قرارداد|تقرير|رسالة|عرض|عقد/;

export function isArtifactRequest(message: string): boolean {
  if (AS_FILE_FORMAT.test(message)) return true;
  if (CREATE_VERB.test(message) && (FILE_FORMAT.test(message) || DELIVERABLE.test(message))) {
    return true;
  }
  return (
    RTL_CREATE_VERB.test(message) &&
    (RTL_FILE_FORMAT.test(message) || RTL_DELIVERABLE.test(message))
  );
}

/**
 * Could the message be a file request that isArtifactRequest can't confirm?
 * Callers ask the intent classifier instead of guessing.
 */
export function mayBeArtifactRequest(message: string): boolean {
  if (isArtifactRequest(message)) return true;
  if (CREATE_VERB.test(message) && MAYBE_FILE.test(message)) return true;
  return RTL_CREATE_VERB.test(message) && RTL_MAYBE_FILE.test(message);
}
