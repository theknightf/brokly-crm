// Actions on a connected page. They always use THAT page's own token (the owner agent's connection),
// looked up from the page / Instagram id of the webhook event. Nothing here uses a company-wide token.
import { graph } from './graph';
import { ConnectionRow, withPageToken } from './store';

/** Hide a Facebook comment (Instagram: PATCH-style `hide` is the same edge on the IG comment id). */
export function hideComment(db: any, conn: ConnectionRow, commentId: string) {
  return withPageToken(db, conn, (token) =>
    graph(commentId, { token, method: 'POST', params: conn.platform === 'instagram' ? { hide: 'true' } : { is_hidden: 'true' } })
  );
}

/** Private reply to a comment (opens a Messenger / Instagram DM thread). */
export function sendPrivateReply(db: any, conn: ConnectionRow, commentId: string, text: string) {
  return withPageToken(db, conn, (token) =>
    graph(`${conn.page_id}/messages`, {
      token,
      method: 'POST',
      body: { recipient: { comment_id: commentId }, message: { text }, messaging_type: 'RESPONSE' },
    })
  );
}

/** Reply inside an existing conversation (24h messaging window rules of Meta apply). */
export function sendMessage(db: any, conn: ConnectionRow, recipientId: string, text: string) {
  return withPageToken(db, conn, (token) =>
    graph(`${conn.page_id}/messages`, {
      token,
      method: 'POST',
      body: { recipient: { id: recipientId }, message: { text }, messaging_type: 'RESPONSE' },
    })
  );
}
