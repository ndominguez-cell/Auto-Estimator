import { createServiceClient } from '@/lib/supabase/server';
import { encryptSecret, decryptSecret } from '@/lib/crypto';
import { googleOAuthConfigError, googleTokenErrorMessage } from '@/lib/google-oauth.mjs';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

export async function getValidAccessToken(userId: string): Promise<string> {
  const configError = googleOAuthConfigError({
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  });
  // Missing secrets used to be sent as the literal "undefined", and Google
  // answered invalid_client / "The OAuth client was not found."
  if (configError) throw new Error(configError);

  const supabase = createServiceClient();
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('google_refresh_token, google_access_token, google_token_expiry')
    .eq('id', userId)
    .single();

  // Tokens are stored encrypted at rest (legacy plaintext passes through).
  const refreshToken = decryptSecret(profile?.google_refresh_token);
  const accessToken = decryptSecret(profile?.google_access_token);

  if (error || !refreshToken) {
    throw new Error('Gmail not connected. Please connect Gmail in Settings.');
  }

  const expiry = profile?.google_token_expiry ? new Date(profile.google_token_expiry) : new Date(0);
  const isExpired = expiry.getTime() - Date.now() < 60_000; // refresh 1 min early

  if (!isExpired && accessToken) {
    return accessToken;
  }

  // Refresh the access token
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(googleTokenErrorMessage(err));
  }

  const tokens = await res.json();
  const newExpiry = new Date(Date.now() + tokens.expires_in * 1000).toISOString();

  await supabase.from('profiles').update({
    google_access_token: encryptSecret(tokens.access_token),
    google_token_expiry: newExpiry,
  }).eq('id', userId);

  return tokens.access_token as string;
}

export async function gmailFetch(
  accessToken: string,
  path: string,
  options: RequestInit = {}
): Promise<Response> {
  return fetch(`${GMAIL_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
  });
}

export interface MailAttachment {
  filename: string;
  mimeType: string;
  content: Buffer;
}

/**
 * Gmail caps a message at 25MB including base64 overhead (~33%). Stay well
 * under it — insurance certs and bonds are small; a full plan set is not
 * something to email, and is better shared from the document library.
 */
export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

export function buildMimeMessage(params: {
  to: string;
  subject: string;
  body: string;
  from?: string;
  attachments?: MailAttachment[];
}): string {
  const attachments = params.attachments ?? [];

  if (attachments.length === 0) {
    const raw = [
      `To: ${params.to}`,
      `Subject: ${params.subject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      params.body,
    ].join('\r\n');
    return Buffer.from(raw).toString('base64url');
  }

  // Boundary must not appear in any part; a random token makes that safe.
  const boundary = `ngu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const parts: string[] = [
    `To: ${params.to}`,
    `Subject: ${params.subject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    params.body,
  ];

  for (const att of attachments) {
    // Strip quotes/newlines so a filename cannot break out of the header.
    const safeName = att.filename.replace(/["\r\n]/g, '_');
    parts.push(
      `--${boundary}`,
      `Content-Type: ${att.mimeType}; name="${safeName}"`,
      `Content-Disposition: attachment; filename="${safeName}"`,
      'Content-Transfer-Encoding: base64',
      '',
      // RFC 2045 caps encoded lines at 76 characters.
      att.content.toString('base64').replace(/(.{76})/g, '$1\r\n'),
    );
  }

  parts.push(`--${boundary}--`, '');
  return Buffer.from(parts.join('\r\n')).toString('base64url');
}
