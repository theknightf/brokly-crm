// WhatsApp Cloud API — for now ONE company number, configured in the environment:
//   WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN
//
// All sending goes through resolveWhatsAppSender(). Today it ignores the agent and returns the company number.
// Per-agent WhatsApp (Embedded Signup) later only changes THIS function (look the agent up in a table, read the
// token from Vault like connected_pages does); callers already pass the agent, so no caller has to change.
import { graph } from './graph';

export interface WhatsAppSender {
  phoneNumberId: string;
  accessToken: string;
  /** null = the shared company number; a user id once per-agent numbers exist. */
  ownerUserId: string | null;
}

export async function resolveWhatsAppSender(_db: unknown, _agentId?: string | null): Promise<WhatsAppSender | null> {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!phoneNumberId || !accessToken) return null;
  return { phoneNumberId, accessToken, ownerUserId: null };
}

/** Plain text message (inside the 24h customer-service window; outside it Meta requires an approved template). */
export function sendWhatsAppText(sender: WhatsAppSender, to: string, text: string) {
  return graph(`${sender.phoneNumberId}/messages`, {
    token: sender.accessToken,
    method: 'POST',
    body: { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } },
  });
}
