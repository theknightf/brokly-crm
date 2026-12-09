// Meta (Facebook / Instagram) integration settings. Everything secret comes from the environment; nothing is hard coded.
//
//   META_APP_ID                 Meta app id
//   META_APP_SECRET             Meta app secret (also signs/verifies the OAuth state and the webhook body)
//   META_WEBHOOK_VERIFY_TOKEN   any random string; the same value is typed into the Meta webhook settings
//   META_LOGIN_CONFIG_ID        optional: Facebook Login for Business configuration id (replaces the scope list)
//   META_GRAPH_VERSION          optional, default below
//   NEXT_PUBLIC_SITE_URL        public https URL of the CRM (OAuth redirect + webhook base)

export const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';
export const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

/** Permissions requested at login (used when no Facebook Login for Business configuration id is set). */
export const META_SCOPES = [
  'public_profile',
  'pages_show_list',
  'pages_manage_metadata', // subscribe the page to the app
  'pages_read_engagement',
  'pages_manage_engagement', // hide / reply to comments
  'pages_messaging', // private replies + messages
  'leads_retrieval', // read Lead Ads form data
  'business_management',
  'instagram_basic',
  'instagram_manage_comments',
  'instagram_manage_messages',
];

/** Webhook fields each connected Page is subscribed to. `leadgen` is dropped automatically if the app lacks access to it. */
export const PAGE_FIELDS = ['feed', 'messages', 'leadgen'] as const;

export function metaConfigured(): boolean {
  return !!(process.env.META_APP_ID && process.env.META_APP_SECRET);
}

export function appId(): string {
  return process.env.META_APP_ID || '';
}
export function appSecret(): string {
  return process.env.META_APP_SECRET || '';
}

/** The CRM's public origin (no trailing slash). Falls back to the request's own origin. */
export function siteOrigin(request?: Request): string {
  const env = (process.env.NEXT_PUBLIC_SITE_URL || '').trim().replace(/\/+$/, '');
  if (env) return env;
  if (request) return new URL(request.url).origin;
  return '';
}

export function redirectUri(request?: Request): string {
  return `${siteOrigin(request)}/api/meta/callback`;
}
