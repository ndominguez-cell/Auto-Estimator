/**
 * Supabase reports auth failures as terse strings — "Invalid login
 * credentials", "Email not confirmed" — which the auth pages used to render
 * verbatim. A user who has just signed up and cannot get in learns nothing
 * from those, and the two most common causes (an unconfirmed email, and a
 * password that never got set because the second signup attempt silently
 * no-oped) look identical. Map the cases we can actually act on to copy that
 * names the next step, and flag the ones with a self-service fix.
 */

export interface AuthErrorLike {
  code?: string;
  message?: string;
  status?: number;
}

export interface FriendlyAuthError {
  message: string;
  /** Unconfirmed email — offer to resend the confirmation link. */
  canResendConfirmation: boolean;
  /** Wrong/unknown password — offer the reset-link escape hatch. */
  canResetPassword: boolean;
}

function classify(error: AuthErrorLike): string {
  if (error.code) return error.code;
  // Older supabase-js releases omit `code`; fall back to the message text.
  const m = (error.message ?? '').toLowerCase();
  if (m.includes('email not confirmed')) return 'email_not_confirmed';
  if (m.includes('invalid login credentials')) return 'invalid_credentials';
  if (m.includes('rate limit') || m.includes('too many requests')) return 'over_email_send_rate_limit';
  if (m.includes('already registered')) return 'email_exists';
  return '';
}

export function friendlyAuthError(error: AuthErrorLike | null | undefined): FriendlyAuthError {
  const fallback = error?.message || 'Something went wrong. Please try again.';
  if (!error) return { message: fallback, canResendConfirmation: false, canResetPassword: false };

  switch (classify(error)) {
    case 'email_not_confirmed':
      return {
        message:
          'This account still needs to be confirmed. Open the confirmation email we sent you — ' +
          'check spam/junk too — or send yourself a fresh link below.',
        canResendConfirmation: true,
        canResetPassword: false,
      };

    case 'invalid_credentials':
      return {
        message:
          'That email and password do not match an account. If you just signed up, confirm your ' +
          'email first — or send yourself a password reset link to set a new one.',
        canResendConfirmation: true,
        canResetPassword: true,
      };

    case 'over_email_send_rate_limit':
    case 'over_request_rate_limit':
      return {
        message: 'Too many emails requested in a short window. Wait about an hour and try again.',
        canResendConfirmation: false,
        canResetPassword: false,
      };

    case 'email_exists':
    case 'user_already_exists':
      return {
        message: 'An account already exists for this email. Sign in instead, or reset the password.',
        canResendConfirmation: false,
        canResetPassword: true,
      };

    case 'weak_password':
      return {
        message: 'That password is too weak. Use at least 8 characters.',
        canResendConfirmation: false,
        canResetPassword: false,
      };

    case 'email_address_invalid':
      return {
        message: 'That email address is not valid. Check it for typos.',
        canResendConfirmation: false,
        canResetPassword: false,
      };

    case 'signup_disabled':
      return {
        message: 'New signups are turned off for this workspace. Ask an admin to invite you.',
        canResendConfirmation: false,
        canResetPassword: false,
      };

    case 'otp_expired':
      return {
        message: 'That link has expired. Send yourself a new one below.',
        canResendConfirmation: true,
        canResetPassword: true,
      };

    case 'same_password':
      return {
        message: 'That is already your current password. Choose a different one.',
        canResendConfirmation: false,
        canResetPassword: false,
      };

    default:
      return { message: fallback, canResendConfirmation: false, canResetPassword: false };
  }
}
