import { createClient } from '@supabase/supabase-js';
import { isTokenError, MetaError } from './graph';

/** Service-role client: the only writer of connected_pages and the only reader of Vault. Server only. */
export function adminDb(): any {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Server is missing the Supabase service role configuration');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function storeSecret(db: any, secret: string, name: string): Promise<string> {
  const { data, error } = await db.rpc('meta_store_secret', { p_secret: secret, p_name: `${name}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, p_description: 'Meta access token' });
  if (error || !data) throw new Error(error?.message || 'Could not store the token');
  return data as string;
}

export async function readSecret(db: any, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const { data, error } = await db.rpc('meta_read_secret', { p_id: id });
  if (error) throw new Error(error.message);
  return (data as string | null) ?? null;
}

export async function deleteSecret(db: any, id: string | null | undefined): Promise<void> {
  if (!id) return;
  await db.rpc('meta_delete_secret', { p_id: id });
}

export interface ConnectionRow {
  id: string;
  user_id: string;
  platform: 'facebook' | 'instagram';
  external_id: string;
  page_id: string;
  page_name: string;
  token_secret_id: string | null;
  subscribed_fields: string[];
  status: 'active' | 'token_expired' | 'disconnected';
}

/** In-app message to an agent (shows in the notification bell). Never throws: a notification must not break the caller. */
export async function notifyAgent(db: any, userId: string, title: string, message: string, link = '/settings?tab=integrations') {
  try {
    await db.from('notifications').insert({ user_id: userId, title, message, reference_link: link, channel: 'in_app' });
  } catch {
    /* best effort */
  }
}

/** A token the Graph API rejected (code 190 & co): mark every connection of that page, tell the owner to reconnect. */
export async function markTokenExpired(db: any, pageId: string, detail: string) {
  const { data: rows } = await db
    .from('connected_pages')
    .update({ status: 'token_expired', last_error: detail.slice(0, 300), updated_at: new Date().toISOString() })
    .eq('page_id', pageId)
    .eq('status', 'active')
    .select('user_id, page_name');
  const owners = new Map<string, string>();
  for (const r of rows || []) owners.set(r.user_id, r.page_name);
  for (const [userId, name] of owners) {
    await notifyAgent(db, userId, 'Facebook / Instagram connection expired', `The connection to "${name}" stopped working. Open Settings → Integrations and press Reconnect.`);
  }
}

/** Page token for a connection (Vault). Marks the connection expired when Meta later rejects it (see withPageToken). */
export async function pageTokenFor(db: any, conn: Pick<ConnectionRow, 'token_secret_id'>): Promise<string | null> {
  return readSecret(db, conn.token_secret_id);
}

/** Run a Graph call with this connection's own page token; a token error flips the connection to token_expired. */
export async function withPageToken<T>(db: any, conn: ConnectionRow, fn: (token: string) => Promise<T>): Promise<T> {
  if (conn.status !== 'active') throw new Error(`Connection is ${conn.status}`);
  const token = await pageTokenFor(db, conn);
  if (!token) throw new Error('No token stored for this connection');
  try {
    return await fn(token);
  } catch (e) {
    if (isTokenError(e)) await markTokenExpired(db, conn.page_id, (e as MetaError).message);
    throw e;
  }
}
