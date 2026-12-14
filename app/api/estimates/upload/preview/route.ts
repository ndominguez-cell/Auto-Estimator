import { NextRequest, NextResponse } from 'next/server';
import { forbidNonWriter, requireUser } from '@/lib/auth';
import { workspaceAiModel } from '@/lib/ai-model-settings';
import { chatJson } from '@/lib/ai/openrouter';
import { geminiGenerateContent, inlineDocumentPart } from '@/lib/ai/gemini-generate.mjs';
import { createServiceClient } from '@/lib/supabase/server';
import { parseExternalEstimate, shouldParseWithAi } from '@/lib/external-estimate.mjs';
import { NO_TEXT_MODEL_MESSAGE, resolveUploadParseModel, unstructuredParsePrompt } from '@/lib/external-estimate-ai.mjs';

export const maxDuration = 60;

const MAX_BYTES = 8 * 1024 * 1024;

class BodyTooLarge extends Error {}

const PARSE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    project_name: { type: 'string' },
    line_items: { type: 'array' },
  },
};

function parseMapping(value: unknown): Record<string, string | null> | undefined {
  if (!value) return undefined;
  const raw = typeof value === 'string' ? JSON.parse(value) : value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const mapping: Record<string, string | null> = {};
  for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
    if (item == null || item === '') mapping[key] = null;
    else if (typeof item === 'string') mapping[key] = item;
  }
  return mapping;
}

async function readUpload(req: NextRequest) {
  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.includes('multipart/form-data')) {
    const form = await req.formData();
    const file = form.get('file');
    const textField = form.get('text');
    const text = typeof textField === 'string' ? textField : '';
    if (text.length > MAX_BYTES) throw new BodyTooLarge();
    let bytes: Uint8Array | null = null;
    let filename = '';
    if (file instanceof File && file.size > 0) {
      if (file.size > MAX_BYTES) throw new BodyTooLarge();
      bytes = new Uint8Array(await file.arrayBuffer());
      filename = file.name;
    }
    return {
      bytes,
      filename,
      text,
      mapping: parseMapping(typeof form.get('mapping') === 'string' ? form.get('mapping') : undefined),
      useAi: form.get('use_ai') !== 'false',
    };
  }

  const length = Number(req.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_BYTES) throw new BodyTooLarge();
  const body = await req.json();
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new SyntaxError('Preview body must be an object');
  }
  const raw = body as Record<string, unknown>;
  const text = typeof raw.text === 'string' ? raw.text : '';
  if (text.length > MAX_BYTES) throw new BodyTooLarge();
  let bytes: Uint8Array | null = null;
  if (typeof raw.base64 === 'string' && raw.base64) {
    const decoded = Buffer.from(raw.base64, 'base64');
    if (decoded.byteLength > MAX_BYTES) throw new BodyTooLarge();
    bytes = new Uint8Array(decoded);
  }
  return {
    bytes,
    filename: typeof raw.filename === 'string' ? raw.filename : '',
    text,
    mapping: parseMapping(raw.mapping),
    useAi: raw.use_ai !== false,
  };
}

export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  let upload;
  try {
    upload = await readUpload(req);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return NextResponse.json({ error: 'Upload is larger than 8 MB' }, { status: 413 });
    }
    return NextResponse.json({ error: 'Could not read the upload' }, { status: 400 });
  }
  if (!upload.bytes && !upload.text.trim()) {
    return NextResponse.json({ error: 'Upload a file or paste the estimate' }, { status: 400 });
  }

  const service = createServiceClient();
  const { data: workspace } = await service
    .from('workspaces')
    .select('default_markup_pct, default_margin_pct')
    .eq('id', auth.workspaceId)
    .maybeSingle();
  const markup = Number(workspace?.default_markup_pct ?? 10);
  const margin = Number(workspace?.default_margin_pct ?? 8);

  let parsed = parseExternalEstimate({
    text: upload.text,
    bytes: upload.bytes ?? undefined,
    filename: upload.filename,
    mapping: upload.mapping,
    markup_pct: markup,
    margin_pct: margin,
  });

  if (shouldParseWithAi(parsed, upload.useAi)) {
    const extractionModel = await workspaceAiModel(service, auth.workspaceId!, 'extraction');
    const needsVision = parsed.format === 'pdf' && !parsed.extracted_text;
    const choice = resolveUploadParseModel({
      extractionModel,
      hasGemini: !!process.env.GEMINI_API_KEY,
      hasNous: !!process.env.NOUS_API_KEY,
      needsVision,
    });
    if (!choice) {
      parsed = {
        ...parsed,
        errors: [...parsed.errors, { row: null, message: NO_TEXT_MODEL_MESSAGE }],
      };
    } else {
      try {
        const sourceText = parsed.extracted_text || upload.text;
        let modelText = '';
        if (needsVision && upload.bytes) {
          const generated = await geminiGenerateContent({
            model: choice.model,
            parts: [
              inlineDocumentPart('application/pdf', upload.bytes),
              { text: unstructuredParsePrompt('The estimate is the attached PDF.') },
            ],
            json: true,
          });
          modelText = generated.text;
        } else {
          const { data } = await chatJson<Record<string, unknown>>({
            model: choice.stored,
            max_tokens: 16000,
            temperature: 0,
            schema: PARSE_SCHEMA,
            schemaName: 'uploaded_estimate',
            messages: [
              { role: 'system', content: 'You convert construction estimates into JSON. Reply with JSON only.' },
              { role: 'user', content: unstructuredParsePrompt(sourceText) },
            ],
          });
          modelText = JSON.stringify(data ?? {});
        }
        const structured = parseExternalEstimate({
          text: modelText,
          filename: 'parsed.json',
          markup_pct: markup,
          margin_pct: margin,
          parsed_with: choice.stored,
        });
        parsed = {
          ...structured,
          format: parsed.format,
          warnings: [
            `Line items were read by ${choice.provider === 'gemini' ? 'Google Gemini' : 'Nous Portal'} (${choice.model}). Check every row before saving.`,
            ...structured.warnings,
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Could not parse the estimate';
        parsed = {
          ...parsed,
          errors: [...parsed.errors, { row: null, message }],
        };
      }
    }
  }

  return NextResponse.json(parsed);
}
