import { NextResponse } from 'next/server';
import { graph, isTokenError } from '@/lib/meta/graph';
import { verifyWebhookSignature } from '@/lib/meta/security';
import { adminDb, ConnectionRow, notifyAgent, withPageToken } from '@/lib/meta/store';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** GET — Meta's one-time webhook verification handshake. */
export async function GET(request: Request) {
  const p = new URL(request.url).searchParams;
  const expected = process.env.META_WEBHOOK_VERIFY_TOKEN;
  if (expected && p.get('hub.mode') === 'subscribe' && p.get('hub.verify_token') === expected) {
    return new Response(p.get('hub.challenge') || '', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  return new Response('Forbidden', { status: 403 });
}

async function log(db: any, row: { object?: string; external_id?: string; event?: string; outcome: 'processed' | 'unknown_page' | 'ignored' | 'error'; detail?: string }) {
  try {
    await db.from('meta_webhook_log').insert({ ...row, detail: row.detail?.slice(0, 500) });
  } catch {
    /* logging must never fail the webhook */
  }
}

/** Lead Ads answers come as field_data: [{ name, values: [...] }]. */
function readLeadFields(fieldData: { name: string; values: string[] }[]) {
  const get = (...names: string[]) => {
    for (const n of names) {
      const f = fieldData.find((x) => x.name.toLowerCase() === n);
      const v = f?.values?.[0]?.trim();
      if (v) return v;
    }
    return '';
  };
  const first = get('first_name');
  const last = get('last_name');
  const name = get('full_name', 'name') || [first, last].filter(Boolean).join(' ');
  const phone = get('phone_number', 'phone', 'mobile_number');
  const email = get('email');
  const known = new Set(['full_name', 'name', 'first_name', 'last_name', 'phone_number', 'phone', 'mobile_number', 'email']);
  const extra = fieldData
    .filter((f) => !known.has(f.name.toLowerCase()) && f.values?.[0])
    .map((f) => `${f.name.replace(/_/g, ' ')}: ${f.values.join(', ')}`)
    .join('\n');
  return { name, phone, email, extra };
}

/** A Lead Ads submission on a connected page → a lead assigned straight to the agent who connected that page. */
async function handleLeadgen(db: any, conn: ConnectionRow, value: any) {
  const leadgenId = String(value?.leadgen_id || '');
  if (!leadgenId) return log(db, { object: 'page', external_id: conn.external_id, event: 'leadgen', outcome: 'ignored', detail: 'no leadgen_id' });

  const { data: seen } = await db.from('meta_lead_events').select('id').eq('leadgen_id', leadgenId).maybeSingle();
  if (seen) return; // Meta retries deliveries: one lead per submission

  let fields;
  try {
    const lead = await withPageToken(db, conn, (token) => graph<{ field_data?: { name: string; values: string[] }[] }>(leadgenId, { token }));
    fields = readLeadFields(lead.field_data || []);
  } catch (e) {
    return log(db, { object: 'page', external_id: conn.external_id, event: 'leadgen', outcome: 'error', detail: isTokenError(e) ? 'token_expired' : (e as Error).message });
  }
  if (!fields.phone && !fields.email) {
    await db.from('meta_lead_events').insert({ connected_page_id: conn.id, leadgen_id: leadgenId, outcome: 'error' });
    return log(db, { object: 'page', external_id: conn.external_id, event: 'leadgen', outcome: 'error', detail: 'lead form had no phone or email' });
  }

  const { data: agent } = await db.from('user_profiles').select('id, full_name, is_active').eq('id', conn.user_id).maybeSingle();
  const agentName: string = agent?.full_name || '';
  const initials = agentName.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('');
  const sourceName = conn.platform === 'instagram' ? 'Instagram' : 'Facebook';
  const leadId = crypto.randomUUID();

  // Assigned directly to the page owner (no round-robin). The database's duplicate rule still applies company-wide:
  // a lead whose phone already exists is moved to 'Duplicate Leads' and the original owner is told, exactly like any import.
  const { error } = await db.from('leads').insert({
    id: leadId,
    name: fields.name || `${sourceName} lead`,
    phone: fields.phone,
    email: fields.email || null,
    source: sourceName,
    agent: agentName,
    agent_initials: initials,
    crm_status: 'Fresh Leads',
    lead_status: 'New',
    notes: [`From ${conn.page_name} (${sourceName} Lead Ads)`, fields.extra].filter(Boolean).join('\n'),
    project: '',
    assigned_to: conn.user_id,
    created_by: null,
  });
  if (error) {
    await db.from('meta_lead_events').insert({ connected_page_id: conn.id, leadgen_id: leadgenId, outcome: 'error' });
    return log(db, { object: 'page', external_id: conn.external_id, event: 'leadgen', outcome: 'error', detail: error.message });
  }

  const { data: saved } = await db.from('leads').select('id, crm_status').eq('id', leadId).maybeSingle();
  const duplicate = !saved || saved.crm_status === 'Duplicate Leads';
  await db.from('meta_lead_events').insert({ connected_page_id: conn.id, lead_id: saved ? leadId : null, leadgen_id: leadgenId, outcome: duplicate ? 'duplicate' : 'created' });
  await log(db, { object: 'page', external_id: conn.external_id, event: 'leadgen', outcome: 'processed', detail: duplicate ? 'duplicate' : 'created' });

  if (duplicate) {
    await notifyAgent(db, conn.user_id, 'Duplicate lead from your page', `${fields.name || 'A lead'} from "${conn.page_name}" already exists in the CRM, so it was not added to your list.`, '/duplicates');
  } else {
    await notifyAgent(db, conn.user_id, `New lead from ${conn.page_name}`, `${fields.name || 'New lead'} ${fields.phone || fields.email}`, `/leads/${leadId}`);
  }
}

/**
 * POST — webhook events. The body is verified with Meta's signature, then every entry is routed by the page /
 * Instagram account id in `connected_pages` to the agent who connected it. Unknown ids are logged and ignored.
 * Always answers 200 once the signature is valid, so Meta does not retry events we deliberately skip.
 */
export async function POST(request: Request) {
  const raw = await request.text();
  if (!verifyWebhookSignature(raw, request.headers.get('x-hub-signature-256'))) {
    return new Response('Invalid signature', { status: 401 });
  }
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response('Bad request', { status: 400 });
  }

  let db: any;
  try {
    db = adminDb();
  } catch {
    return new Response('Server not configured', { status: 503 });
  }

  const object = String(body?.object || '');
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    const externalId = String(entry?.id || '');
    try {
      const { data: conn } = await db.from('connected_pages').select('*').eq('external_id', externalId).neq('status', 'disconnected').maybeSingle();
      if (!conn) {
        await log(db, { object, external_id: externalId, outcome: 'unknown_page', detail: 'not connected by any agent' });
        continue;
      }
      await db.from('connected_pages').update({ last_event_at: new Date().toISOString() }).eq('id', conn.id);

      for (const change of Array.isArray(entry.changes) ? entry.changes : []) {
        if (change?.field === 'leadgen') await handleLeadgen(db, conn as ConnectionRow, change.value);
        // Comments (feed / comments) and messages are routed to this page's agent and token (see lib/meta/pageActions.ts:
        // hideComment, sendPrivateReply, sendMessage). No automatic reply rule is defined yet, so nothing is sent.
      }
    } catch (e) {
      await log(db, { object, external_id: externalId, outcome: 'error', detail: (e as Error).message });
    }
  }
  return NextResponse.json({ ok: true });
}
