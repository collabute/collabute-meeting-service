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
