import { NextResponse } from 'next/server';
import { getClientById } from '@/lib/db';
import { env } from '@/lib/env';
import { mintPreviewToken, PREVIEW_TTL_SECONDS } from '@/lib/portal-preview';

export const runtime = 'nodejs';

/**
 * POST /api/clients/[id]/portal-preview — a link that opens the real portal page showing what
 * this client is sent. Admin only (proxy.ts covers /api/clients/*); the link itself works for
 * a few minutes and is read-only.
 */
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const client = await getClientById(id);
  if (!client) return NextResponse.json({ error: 'Client not found' }, { status: 404 });

  if (!env.NEXT_PUBLIC_PORTAL_URL) {
    return NextResponse.json({ error: 'NEXT_PUBLIC_PORTAL_URL is not set' }, { status: 400 });
  }
  if (!client.memberstack_id) {
    // The portal is keyed to the member account; with none there is nothing they could see.
    return NextResponse.json(
      { error: 'This client has no portal account yet, so there is nothing to preview.' },
      { status: 400 },
    );
  }

  const url = new URL(env.NEXT_PUBLIC_PORTAL_URL);
  url.searchParams.set('preview', mintPreviewToken(client.memberstack_id));
  console.log(`[portal-preview] link created for client ${client.id}`);
  return NextResponse.json({ url: url.toString(), expiresInSeconds: PREVIEW_TTL_SECONDS });
}
