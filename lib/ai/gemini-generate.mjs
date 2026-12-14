/**
 * Native Gemini generateContent for the two calls the OpenAI-compatible
 * chat route cannot make: inline PDF/image bytes, and Google Search grounding.
 * Remote signed URLs still stay off this provider (lib/ai/providers.mjs).
 */

import { describeAiHttpError, missingProviderKeyMessage } from './providers.mjs';

export class GeminiCallError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'GeminiCallError';
    this.status = status;
  }
}

export async function geminiGenerateContent({ model, systemText = '', parts, json = false, googleSearch = false }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new GeminiCallError(missingProviderKeyMessage('gemini'), 503);
  const bare = String(model ?? '').replace(/^models\//, '').trim();
  if (!bare) throw new GeminiCallError('Google Gemini model id is missing', 400);

  const body = {
    contents: [{ role: 'user', parts }],
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    ...(json ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
    ...(googleSearch ? { tools: [{ google_search: {} }] } : {}),
  };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(bare)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': key,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const message = payload?.error?.message ?? text.slice(0, 300);
    throw new GeminiCallError(describeAiHttpError(res.status, message, 'gemini'), res.status);
  }
  const candidate = payload?.candidates?.[0];
  const answer = (candidate?.content?.parts ?? [])
    .map(part => (typeof part?.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
  if (!answer) throw new GeminiCallError('Google Gemini returned an empty response', 502);
  const chunks = candidate?.groundingMetadata?.groundingChunks ?? payload?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const urls = [];
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    if (typeof uri === 'string' && uri) urls.push(uri);
  }
  const usage = payload?.usageMetadata ?? {};
  return {
    text: answer,
    urls,
    usage: {
      input_tokens: usage.promptTokenCount ?? 0,
      output_tokens: usage.candidatesTokenCount ?? 0,
    },
  };
}

export function inlineDocumentPart(mimeType, bytes) {
  const data = Buffer.from(bytes).toString('base64');
  return { inlineData: { mimeType, data } };
}
