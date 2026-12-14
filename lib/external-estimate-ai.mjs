/**
 * Which model may structure an uploaded estimate that is not already a table.
 * OpenRouter is intentionally absent: this path exists for when that account
 * has no credit.
 */

import { GEMINI_DEFAULT_MODEL, parseGeminiModel, parseNousModel } from './ai/providers.mjs';
import { TRADES } from './external-estimate.mjs';

export function resolveUploadParseModel({ extractionModel, hasGemini, hasNous, needsVision }) {
  const gemini = parseGeminiModel(extractionModel);
  const nous = parseNousModel(extractionModel);
  if (needsVision) {
    if (!hasGemini) return null;
    if (gemini) return { provider: 'gemini', model: gemini.model, stored: gemini.stored };
    return { provider: 'gemini', model: GEMINI_DEFAULT_MODEL, stored: `gemini:${GEMINI_DEFAULT_MODEL}` };
  }
  if (gemini && hasGemini) return { provider: 'gemini', model: gemini.model, stored: gemini.stored };
  if (nous && hasNous) return { provider: 'nous', model: nous.model, stored: nous.stored };
  if (hasGemini) return { provider: 'gemini', model: GEMINI_DEFAULT_MODEL, stored: `gemini:${GEMINI_DEFAULT_MODEL}` };
  if (hasNous) return { provider: 'nous', model: 'hermes-4-70b', stored: 'nous:hermes-4-70b' };
  return null;
}

export function unstructuredParsePrompt(sourceText) {
  return `Turn the construction estimate below into JSON for a bid platform. Use only numbers and scope that are actually in the source. Do not invent quantities.

Return a JSON object with:
- project_name (string)
- name (string, estimate title)
- markup_pct (number, percent, default 10)
- margin_pct (number, percent, default 8)
- notes (string)
- assumptions (array of strings)
- exclusions (array of strings)
- confidence ("high", "medium", or "low")
- gc_name, city, state, address, bid_due_date (YYYY-MM-DD), scope when present
- line_items: array of { trade, description, qty, unit, unit_price, total, basis }

trade should be one of: ${TRADES.join(', ')}. Use Other when nothing fits.
total must equal qty × unit_price. If only a lump sum is known, qty is 1 and unit is LS.

SOURCE:
${String(sourceText ?? '').slice(0, 100_000)}`;
}

export const NO_TEXT_MODEL_MESSAGE =
  'This upload is not a CSV, XLSX, or JSON estimate, so it needs Nous Portal or Google Gemini to turn it into line items. Set NOUS_API_KEY or GEMINI_API_KEY and preview again. OpenRouter is not used for this import. You can also download the CSV template or paste a fenced csv block from the prompt.';
