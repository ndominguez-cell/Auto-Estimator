/**
 * What to tell Nick when a paid AI feature cannot run.
 * Upload Project does not call OpenRouter.
 */

export const UPLOAD_PROJECT_PATH = '/estimates/upload';

export const UPLOAD_PROJECT_HINT =
  'You can upload a takeoff or estimate produced in ChatGPT, Grok, Claude, or a spreadsheet from Upload Project (/estimates/upload). That path does not call OpenRouter.';

export const GEMINI_INLINE_MAX_BYTES = 6 * 1024 * 1024;

export const NOUS_TAKEOFF_MESSAGE =
  'Nous Portal cannot read plan drawings or PDFs, so AI Takeoff cannot run on a Nous model. Pick Google Gemini for a plan set up to 6 MB, pick an OpenRouter model when that account has credit, or upload a takeoff from ChatGPT, Grok, Claude, or a spreadsheet at /estimates/upload.';

export const NOUS_PLAN_SEARCH_MESSAGE =
  'Nous Portal has no web search, so Plan Search cannot run on a Nous model. Pick Google Gemini (Google Search grounding) or an OpenRouter model, paste a plans link on the bid, or upload an estimate at /estimates/upload.';

export const GEMINI_GROUNDING_MESSAGE =
  'Google Gemini could not run a web search with this key. Search grounding is a separate feature and is often unavailable on the free tier. Plan Search on OpenRouter needs OpenRouter credit. Paste a plans link on the bid, or upload an estimate at /estimates/upload.';

export function geminiPlanSetTooLargeMessage(totalBytes) {
  const mb = (Number(totalBytes) / (1024 * 1024)).toFixed(1);
  return `This plan set is ${mb} MB. Google Gemini cannot fetch the signed plan URLs OpenRouter uses, and this Worker only inlines sets up to 6 MB so it stays inside its memory limit. Upload the takeoff from ChatGPT, Grok, Claude, or a spreadsheet at /estimates/upload, or switch AI Takeoff to an OpenRouter model once that account has credit.`;
}

const HINT_PATTERN = /balance is too low|not configured|OPENROUTER_API_KEY|GEMINI_API_KEY|NOUS_API_KEY|credit|payment required|cannot read|too large|no web search|grounding|402/i;

export function withUploadHint(message) {
  const text = String(message ?? '').trim();
  if (!text) return UPLOAD_PROJECT_HINT;
  if (text.includes(UPLOAD_PROJECT_PATH)) return text;
  if (!HINT_PATTERN.test(text)) return text;
  return `${text} ${UPLOAD_PROJECT_HINT}`;
}
