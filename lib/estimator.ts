import { BRAND } from '@/lib/branding';
import type { createServiceClient } from '@/lib/supabase/server';
import { DEFAULT_TRADE_SCOPE, tradeScopeList } from '@/lib/trades';
import { DEFAULT_AI_MODELS } from '@/lib/ai-models';
import type { ChatContentPart } from '@/lib/ai/openrouter';
import type { LineItemAdjustment } from '@/lib/estimate-math';

// Accuracy is the priority for takeoffs, so the estimator defaults to the most
// capable model. A workspace can override this per feature in
// Settings → AI Models; these are the fallbacks when it has not.
export const ESTIMATOR_MODEL = DEFAULT_AI_MODELS.estimator;

// Recommendations and prescriptions narrate a deterministic, code-verified
// packet — they never originate a number — so they don't need the top tier.
export const NARRATION_MODEL = DEFAULT_AI_MODELS.narration;

// Guards. Plan sets can be enormous; cap what we send and report the rest
// instead of silently truncating. Real bid packages routinely run a couple
// hundred sheets issued as individual files, so the caps are sized for a full
// set rather than a sample of it — token/context cost, not the file count, is
// what actually bounds a run, and anything that doesn't fit comes back in
// `skipped`.
const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 400 * 1024 * 1024; // 400MB of plan documents per run
// Long enough for a queued job to start and for OpenRouter (or the model
// provider) to fetch every sheet; short enough that a leaked link dies quickly.
const SIGNED_URL_TTL_SECONDS = 60 * 60;

const PDF_MIME = 'application/pdf';
const IMAGE_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
};

function mimeFor(name: string): string | null {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return PDF_MIME;
  return IMAGE_MIMES[ext] ?? null;
}

/** One plan sheet as a chat content part. PDFs go in as files, everything else as images. */
export function planPart(url: string, name: string, mime: string): ChatContentPart {
  return mime === PDF_MIME
    ? { type: 'file', file: { filename: name, file_data: url } }
    : { type: 'image_url', image_url: { url } };
}

export interface LoadedPlans {
  /** Plan sheets, in input order, ready to put ahead of the instructions. */
  parts: ChatContentPart[];
  reviewed: string[];   // filenames actually sent to the model
  skipped: string[];    // filenames that could not be sent, with reason
  /** Size of every sent file, recorded on its document row. */
  files: { path: string; bytes: number }[];
}

type StorageClient = ReturnType<typeof createServiceClient>;

/** Byte size of each storage object, one folder listing per directory. */
async function storageSizes(serviceClient: StorageClient, paths: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const byFolder = new Map<string, Set<string>>();
  for (const path of paths) {
    const cut = path.lastIndexOf('/');
    const folder = cut === -1 ? '' : path.slice(0, cut);
    if (!byFolder.has(folder)) byFolder.set(folder, new Set());
    byFolder.get(folder)!.add(path.slice(cut + 1));
  }
  await Promise.all(
    Array.from(byFolder, async ([folder, names]) => {
      const { data } = await serviceClient.storage.from('documents').list(folder, { limit: 1000 });
      for (const entry of data ?? []) {
        if (!names.has(entry.name)) continue;
        const size = Number((entry.metadata as { size?: unknown } | null)?.size);
        sizes.set(folder ? `${folder}/${entry.name}` : entry.name, Number.isFinite(size) ? size : 0);
      }
    }),
  );
  return sizes;
}

/**
 * Turn the workspace's stored plan files into content parts the model reads.
 *
 * Each sheet is passed as a short-lived signed Storage URL that OpenRouter
 * (or the model provider) fetches itself. The Worker never holds a plan file
 * in memory — a Worker isolate has 128MB, and a single plan set can be
 * several hundred.
 *
 * This is the core accuracy fix: the model reads the actual drawings and
 * specs, not their filenames.
 */
export async function loadPlanDocuments(
  serviceClient: StorageClient,
  storagePaths: string[],
  fileNames: string[],
): Promise<LoadedPlans> {
  const reviewed: string[] = [];
  const skipped: string[] = [];

  // Type check first, so an unsupported file never burns a document slot.
  const candidates: { path: string; name: string; mime: string }[] = [];
  for (let i = 0; i < storagePaths.length; i++) {
    const path = storagePaths[i];
    const name = fileNames[i] ?? path.split('/').pop() ?? `file-${i + 1}`;
    const mime = mimeFor(name);
    if (!mime) {
      skipped.push(`${name} (unsupported file type — upload PDF or image)`);
      continue;
    }
    candidates.push({ path, name, mime });
  }

  for (const over of candidates.slice(MAX_FILES)) {
    skipped.push(`${over.name} (over ${MAX_FILES}-document limit for one analysis)`);
  }

  // The byte budget is applied in input order, so a run is reproducible.
  const sizes = await storageSizes(serviceClient, candidates.slice(0, MAX_FILES).map(file => file.path));
  const accepted: { path: string; name: string; mime: string; bytes: number }[] = [];
  let totalBytes = 0;
  for (const file of candidates.slice(0, MAX_FILES)) {
    const bytes = sizes.get(file.path);
    if (bytes === undefined) {
      skipped.push(`${file.name} (not found in storage)`);
      continue;
    }
    if (totalBytes + bytes > MAX_TOTAL_BYTES) {
      skipped.push(`${file.name} (would exceed the ${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)}MB per-analysis limit)`);
      continue;
    }
    totalBytes += bytes;
    accepted.push({ ...file, bytes });
  }

  const parts: ChatContentPart[] = [];
  const files: { path: string; bytes: number }[] = [];
  if (accepted.length) {
    const { data: signed, error } = await serviceClient.storage
      .from('documents')
      .createSignedUrls(accepted.map(file => file.path), SIGNED_URL_TTL_SECONDS);
    const urlByPath = new Map((signed ?? []).filter(s => s.signedUrl && !s.error).map(s => [s.path, s.signedUrl]));
    for (const file of accepted) {
      const url = error ? null : urlByPath.get(file.path);
      if (!url) {
        skipped.push(`${file.name} (could not create a download link)`);
        continue;
      }
      reviewed.push(file.name);
      files.push({ path: file.path, bytes: file.bytes });
      parts.push(planPart(url, file.name, file.mime));
    }
  }

  return { parts, reviewed, skipped, files };
}

// Everything after the scope block is scope-independent, so it is defined once
// and appended by buildEstimatorSystemPrompt below.
const BID_PROTOCOL = `BID PROTOCOL — follow it exactly:
1. TAKEOFF FROM THE DOCUMENTS. Read the attached drawings and specifications. Derive every quantity from what is actually shown: plan dimensions, civil/site plans, grading and paving plans, details, and quantity/schedule tables. Do NOT infer quantities from the file name or the project type — quantities come from the drawings.
2. TRACEABILITY. Every line item must be traceable to something in the documents. In each line item's "basis" field, cite where the quantity came from (e.g. "Sheet C-3 paving plan, scaled area" or "Concrete schedule, sheet S-2"). Never fabricate a quantity to fill a gap.
2a. QUANTITY / PRICE CONTRACT — this is arithmetic, not prose, and it is enforced downstream. total MUST equal qty x unit_price for every line. There are exactly two ways to handle scope you cannot quantify from the drawings:
   - Carrying money for it: set qty to 1, unit to "LS", and put the full lump-sum allowance in unit_price so total equals that allowance. Say "lump-sum allowance" and why in basis, and list what is missing under missing_documents.
   - Carrying no money for it: set qty, unit_price AND total all to 0, put "TBD — not found in provided plans" in the description, and list it under missing_documents.
   NEVER emit a line with qty 0 and a non-zero unit_price. A price with no quantity reads as $0 of scope and silently drops it out of the bid.
3. PRICING. Unit prices must reflect current (2025–2026) ${BRAND.market} market rates. For trades ${BRAND.companyMark} self-performs, price them as a self-performing contractor; for trades that would be subcontracted out, price them as a subcontractor quote a GC would receive, and say so in the line item's basis.
4. STANDARD ALLOWANCES. Apply normal, itemized allowances where the trade calls for it (e.g. concrete waste/shrinkage, earthwork swell/compaction, mobilization). State each allowance in the line item or assumptions — do not bury it invisibly in a unit price.
5. SCOPE HYGIENE. List exclusions (work NOT covered by this bid, including anything outside the scope above) and assumptions explicitly. Note any missing information that would materially change the bid (no geotechnical report, no addenda, illegible sheets, missing details).
6. CONFIDENCE. Report overall confidence: "high" only when the documents fully support the takeoff, "medium" when key sheets or details are missing, "low" when the documents are insufficient for a real takeoff.

Return only the structured object requested. total is computed from the line items downstream — you do not need to sum them.`;

/**
 * The estimator system prompt — deliberately scope-INDEPENDENT.
 *
 * Prompt caching is a prefix match over tools -> system -> messages, so anything
 * that varies between runs must sit AFTER the plan documents or nothing before
 * it can ever be reused. The trade scope is the thing that varies most (adding a
 * trade and re-running is the single most common re-analysis), so it moved out
 * of here and into buildScopeInstruction(), which is sent after the sheets.
 * Keeping it in the system prompt made every re-run re-read the whole plan set
 * at full price.
 */
export const ESTIMATOR_PROTOCOL_PROMPT = `You are a senior construction estimator for ${BRAND.companyName}, ${BRAND.descriptor}. You are preparing a real bid that will be submitted to a general contractor or owner, so the numbers must reflect the actual documents — not assumptions.

The bid scope — the trades you may price — is stated in the request that follows the drawings. Price those trades and only those trades; work shown in the documents that falls outside them must NOT be priced, and belongs under exclusions instead.

${BID_PROTOCOL}`;

/**
 * The scope half of the instruction, sent with the request rather than in the
 * system prompt so a scope change does not invalidate the cached plan set.
 *
 * The scope comes from the user — workspace defaults set in Settings →
 * Estimating, plus anything added on for this one estimate — so the same
 * estimator can price just NGU's self-performed site work or the full project.
 */
export function buildScopeInstruction(trades: string[]): string {
  const scope = trades.length ? trades : DEFAULT_TRADE_SCOPE;
  const fullProject = scope.length >= 12;

  return `BID SCOPE — price these trades and ONLY these trades:
${tradeScopeList(scope)}

Work shown in the documents that falls outside the scope above must NOT be priced — list it under exclusions instead. ${
    fullProject
      ? 'This is a full-project estimate: cover every listed trade the documents call for, and organize the line items trade by trade so the whole project reads as one bid.'
      : 'This is a trade-scoped bid: stay inside the listed trades even when the drawings cover a much larger project.'
  }

Every line item's "trade" field must be exactly one of these names, with no parenthetical: ${scope.join(' | ')}.`;
}

/**
 * The full estimator prompt for one scope, as a single string.
 *
 * Kept because the scope instruction and the protocol are one document
 * conceptually — this is what the model effectively reads, just delivered in two
 * pieces so the expensive half stays cacheable.
 */
export function buildEstimatorSystemPrompt(trades: string[]): string {
  return `${ESTIMATOR_PROTOCOL_PROMPT}\n\n${buildScopeInstruction(trades)}`;
}

// JSON Schema for structured output. line_items stays compatible with the
// EstimateLineItem shape the editor/CSV already read; extra fields are ignored
// by the UI but preserved in storage for auditability.
export const ESTIMATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ai_summary', 'line_items', 'markup_pct', 'confidence', 'assumptions', 'exclusions', 'missing_documents'],
  properties: {
    ai_summary: { type: 'string' },
    line_items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['trade', 'description', 'qty', 'unit', 'unit_price', 'total', 'basis'],
        properties: {
          trade: { type: 'string' },
          description: { type: 'string' },
          qty: { type: 'number' },
          unit: { type: 'string' },
          unit_price: { type: 'number' },
          total: { type: 'number' },
          basis: { type: 'string', description: 'Where the quantity came from in the documents' },
        },
      },
    },
    markup_pct: { type: 'number' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    assumptions: { type: 'array', items: { type: 'string' } },
    exclusions: { type: 'array', items: { type: 'string' } },
    missing_documents: { type: 'array', items: { type: 'string' } },
  },
} as const;

export interface EstimateAI {
  ai_summary: string;
  line_items: Array<{ trade: string; description: string; qty: number; unit: string; unit_price: number; total: number; basis?: string }>;
  markup_pct: number;
  confidence: 'high' | 'medium' | 'low';
  assumptions: string[];
  exclusions: string[];
  missing_documents: string[];
}

// Structured takeoff metadata, stored in the estimates.takeoff jsonb column and
// rendered in the UI so a reviewer sees confidence, gaps, and which documents
// were actually analyzed — kept separate from the user-editable `notes` field.
export interface TakeoffMeta {
  confidence: 'high' | 'medium' | 'low' | null;
  assumptions: string[];
  exclusions: string[];
  missing_documents: string[];
  documents_reviewed: string[];
  documents_skipped: string[];
  /** Line items the math reconciler had to correct — see lib/estimate-math.ts. */
  adjustments?: LineItemAdjustment[];
  analyzed_at: string;
}

const dedupe = (xs: string[]) => Array.from(new Set(xs.filter(Boolean)));

export function buildTakeoff(
  ai: EstimateAI,
  plans: LoadedPlans,
  analyzedAt: string,
  prev?: Partial<TakeoffMeta> | null,
  adjustments: LineItemAdjustment[] = []
): TakeoffMeta {
  return {
    confidence: ai.confidence ?? null,
    assumptions: dedupe([...(prev?.assumptions ?? []), ...(ai.assumptions ?? [])]),
    exclusions: dedupe([...(prev?.exclusions ?? []), ...(ai.exclusions ?? [])]),
    missing_documents: dedupe([...(prev?.missing_documents ?? []), ...(ai.missing_documents ?? [])]),
    documents_reviewed: dedupe([...(prev?.documents_reviewed ?? []), ...plans.reviewed]),
    documents_skipped: dedupe([...(prev?.documents_skipped ?? []), ...plans.skipped]),
    adjustments,
    analyzed_at: analyzedAt,
  };
}
