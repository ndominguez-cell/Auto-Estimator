import { extractJson } from '@/lib/ai/openrouter';
import { geminiGenerateContent, inlineDocumentPart, GeminiCallError } from '@/lib/ai/gemini-generate.mjs';
import type { EstimateAI } from '@/lib/estimator';
import type { InlinedPlanFile } from '@/lib/plan-inline';

const JSON_HINT = `Return a JSON object with these keys only:
ai_summary (string),
line_items (array of {trade, description, qty, unit, unit_price, total, basis}),
markup_pct (number),
confidence ("high" | "medium" | "low"),
assumptions (array of strings),
exclusions (array of strings),
missing_documents (array of strings).
total on every line must equal qty × unit_price.`;

/**
 * One Gemini takeoff. Plan bytes are already in memory (capped by the caller).
 * The protocol is the system instruction; the scope stays in the user turn,
 * matching the OpenRouter ordering so the two paths ask for the same work.
 */
export async function takeoffWithGemini(input: {
  model: string;
  files: InlinedPlanFile[];
  protocol: string;
  instructions: string;
}): Promise<EstimateAI> {
  const parts = [
    ...input.files.map(file => inlineDocumentPart(file.mime, file.bytes)),
    { text: `${input.instructions}\n\n${JSON_HINT}` },
  ];
  try {
    const result = await geminiGenerateContent({
      model: input.model,
      systemText: input.protocol,
      parts,
      json: true,
    });
    return extractJson(result.text) as EstimateAI;
  } catch (error) {
    if (error instanceof GeminiCallError) throw error;
    throw error;
  }
}
