import { createHmac, timingSafeEqual } from 'crypto';
import { env } from './env';

/**
 * "View portal as this client" — a short-lived token the dashboard mints so an admin can open
 * the real portal page and see exactly what one member is sent, without that member's login.
 *
 * It stands in for the Memberstack token on GET /api/portal and nowhere else. It names one
 * member, expires in minutes, and can only be minted from behind the dashboard login.
 *
 * The signing key is DERIVED from SESSION_SECRET rather than being it. The dashboard cookie
 * (lib/auth.ts, proxy.ts) accepts any `payload.signature` signed with SESSION_SECRET itself,
 * so a preview token signed the same way would double as an admin login — and these tokens
 * travel in a URL. A separate key means neither can ever pass for the other.
 */

const PREFIX = 'preview.';
export const PREVIEW_TTL_SECONDS = 15 * 60;

function key(): Buffer {
  return createHmac('sha256', env.SESSION_SECRET).update('portal-preview-key-v1').digest();
}

function sign(body: string): string {
  return createHmac('sha256', key()).update(body).digest('hex');
}

export function isPreviewToken(token: string): boolean {
  return token.startsWith(PREFIX);
}

export function mintPreviewToken(memberstackId: string, now = Date.now()): string {
  const member = Buffer.from(memberstackId, 'utf8').toString('base64url');
  const body = `${member}.${Math.floor(now / 1000) + PREVIEW_TTL_SECONDS}`;
  return `${PREFIX}${body}.${sign(body)}`;
}

/**
 * The member this token previews and how long it has left, or null if it is malformed,
 * forged or expired. The time left matters to the caller: anything it hands out on the
 * strength of this token (signed media links) should not outlive the token itself.
 */
export function verifyPreviewToken(
  token: string,
  now = Date.now(),
): { id: string; secondsLeft: number } | null {
  if (!isPreviewToken(token)) return null;
  const parts = token.slice(PREFIX.length).split('.');
  if (parts.length !== 3) return null;
  const [member, exp, sig] = parts;

  const expected = Buffer.from(sign(`${member}.${exp}`));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  const expires = Number(exp);
  if (!Number.isInteger(expires) || expires * 1000 <= now) return null;

  const id = Buffer.from(member, 'base64url').toString('utf8');
  return id ? { id, secondsLeft: Math.max(1, expires - Math.floor(now / 1000)) } : null;
}
