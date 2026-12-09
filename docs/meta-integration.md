# Meta integration (Facebook / Instagram per agent, WhatsApp company number)

Each sales agent connects **their own** Facebook Pages and Instagram Business / Creator accounts from
**Settings → Integrations**. Leads that come from a connected page are assigned directly to that agent (no round-robin).
Personal Facebook profiles are **not** supported by Meta for this; only Pages and Instagram Business/Creator accounts.

## Environment variables (server)

| Variable | Purpose |
| --- | --- |
| `META_APP_ID`, `META_APP_SECRET` | The Meta app. The secret also signs the OAuth `state` and verifies webhook bodies. |
| `META_WEBHOOK_VERIFY_TOKEN` | Any random string. Type the same value in the Meta webhook settings. |
| `META_LOGIN_CONFIG_ID` | Optional. Facebook Login for Business configuration id. When set it replaces the permission list below. |
| `META_GRAPH_VERSION` | Optional, defaults to the version in `src/lib/meta/config.ts`. Check Meta's current version before going live. |
| `NEXT_PUBLIC_SITE_URL` | Public https URL of the CRM. Used for the OAuth redirect and the webhook URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | Already used by the admin routes. The Meta routes write `connected_pages` and read Vault with it. |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN` | WhatsApp stays on the single company number (see below). |

Never commit these. Set them in Vercel (and locally in `.env.local`).

## Meta app setup

1. Create the app at developers.facebook.com and add **Facebook Login for Business** (or Facebook Login) and **Webhooks**.
2. Valid OAuth redirect URI: `https://<your-crm>/api/meta/callback`.
3. Webhooks → **Page** object: callback URL `https://<your-crm>/api/meta/webhook`, verify token = `META_WEBHOOK_VERIFY_TOKEN`.
   Subscribe the app to the fields `feed`, `messages`, `leadgen`. Do the same under the **Instagram** object (`comments`, `messages`).
4. Permissions requested at login (see `META_SCOPES`): `pages_show_list`, `pages_manage_metadata`, `pages_read_engagement`,
   `pages_manage_engagement`, `pages_messaging`, `leads_retrieval`, `business_management`, `instagram_basic`,
   `instagram_manage_comments`, `instagram_manage_messages`. Confirm this list against Meta's current docs when you submit for review.

## Testing before App Review (pilot)

Until Meta grants **Advanced Access** through App Review, the app is in Development mode and **only people who have a role in the app can
connect pages**: Admins, Developers or Testers. Everyone else gets an error at the Facebook dialog.

To add an agent as a tester:

1. Developers.facebook.com → your app → **App roles → Roles**.
2. **Add People** → choose **Testers** → enter the agent's Facebook name / profile link → Submit.
3. The agent accepts the invitation at facebook.com/settings → **Business integrations** (or from the notification they receive).
4. The agent must also be an **admin of the Facebook Page** they want to connect (and the Instagram account must be a Business/Creator account linked to that Page).
5. The agent then opens **Settings → Integrations → Connect Facebook / Instagram**.

In Development mode, webhooks only deliver real events for users with an app role, and Lead Ads data is only readable for those pages.
Use Meta's **Lead Ads Testing Tool** to send a test lead.

## How it works

- **Connect** (`/api/meta/connect` → Facebook → `/api/meta/callback`): the code is exchanged for a long-lived user token, kept encrypted in
  **Supabase Vault** for 15 minutes (`meta_connect_sessions`), and the agent picks which Pages / Instagram accounts to connect.
- **Pick** (`/api/meta/pages`): for each selection the page is checked against `connected_pages` (a page owned by another agent is blocked and the
  owner's name is shown), the page is subscribed (`POST /{page-id}/subscribed_apps`, `feed,messages,leadgen`; `leadgen` is dropped if the app does
  not have it yet), and the **page access token is stored in Vault**. The table only holds the Vault secret id. An Instagram account is reached through
  its Facebook page, so one page subscription covers both.
- **Webhook** (`/api/meta/webhook`): the body is verified with `X-Hub-Signature-256`. The page / Instagram id of each entry is looked up in
  `connected_pages`; that gives the agent and the token to use. Unknown ids are written to `meta_webhook_log` (`unknown_page`) and ignored.
  - `leadgen` events create a lead **assigned to that agent**. The database's company-wide duplicate rule still applies: a phone that already
    exists goes to "Duplicate Leads" and the original owner is notified as for any import; the page's agent gets a "duplicate" notification.
  - Comments and messages are routed to the right agent and token (`src/lib/meta/pageActions.ts`: `hideComment`, `sendPrivateReply`, `sendMessage`),
    but **no automatic reply rule exists yet**, so nothing is sent. Add the rule where the webhook has the `// Comments …` note.
- **Token health**: a Graph error code `190` (or its expired/revoked subcodes) marks the connection `token_expired`, notifies the agent, and the
  Integrations tab shows **Reconnect**.
- **Disconnect** (agent or admin): unsubscribes the page (unless its other connection is still active), deletes the Vault secret, status `disconnected`.
- **Admin → Connected Pages**: every agent's pages with status, last event, leads generated; disconnect or **reassign** to another agent.
  Reassigning moves the connection (and its token) to the other agent; if the original agent later revokes the app in Facebook, the connection
  goes `token_expired` and the new owner reconnects.

## Database

Migration `20261209010000_meta_connected_pages.sql`: `connected_pages` (RLS: agents read their own rows, admins read all; writes only from the server),
`meta_connect_sessions`, `meta_lead_events` (idempotency by `leadgen_id` + lead count per page), `meta_webhook_log`, and the Vault helper functions
(`service_role` only). There is no `company_id`: the CRM is single-company.

## Flutter app

Open `https://<your-crm>/settings?tab=integrations` in a web view (the user is already signed in there). The Facebook login returns to the same
page. No new endpoint is needed for the app. If the web view loses the session after Facebook's redirect, use a system browser tab instead.

## WhatsApp

Still the single company number from the environment. All WhatsApp sending must go through `resolveWhatsAppSender(db, agentId)` in
`src/lib/meta/whatsapp.ts`; today it ignores the agent. Per-agent numbers (Embedded Signup) will only change that function.
