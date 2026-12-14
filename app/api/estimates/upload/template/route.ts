import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { EXTERNAL_ESTIMATE_PROMPT, TEMPLATE_CSV } from '@/lib/external-estimate.mjs';

export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  if (req.nextUrl.searchParams.get('kind') === 'prompt') {
    return new NextResponse(EXTERNAL_ESTIMATE_PROMPT, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  return new NextResponse(TEMPLATE_CSV, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="ngu-estimate-template.csv"',
    },
  });
}
