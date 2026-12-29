import { brokly, BUILD_ID } from './broklyRuntime';

type Stage =
  'session' | '/auth/v1/token' | '/rest/v1/user_profiles' | 'redirect' | 'storage' | 'startup';
const events: object[] = [];
const correlationId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
let auth = 'initializing';
let worker = 'unknown';

export function record(stage: Stage, message: string, start = Date.now(), status = 0, retry = 0) {
  if (stage === 'session') auth = message;
  events.push({ stage, message, status, durationMs: Date.now() - start, retry });
  if (events.length > 24) events.shift();
}

export function startupReport() {
  const runtime = brokly();
  const ios = /OS (\d+)[_.](\d+)/.exec(navigator.userAgent);
  return JSON.stringify(
    {
      correlationId,
      build: runtime?.build || BUILD_ID,
      ios: ios ? ios[1] + '.' + ios[2] : undefined,
      standalone: !!(
        (navigator as Navigator & { standalone?: boolean }).standalone ||
        window.matchMedia?.('(display-mode: standalone)').matches
      ),
      sw: runtime?.swState() || 'unknown',
      worker,
      auth,
      events,
    },
    null,
    2
  );
}

export function readWorkerVersion() {
  try {
    const controller = navigator.serviceWorker?.controller;
    if (!controller) return;
    const channel = new MessageChannel();
    const timer = setTimeout(() => channel.port1.close(), 1500);
    channel.port1.onmessage = ({ data }) => {
      if (typeof data === 'string' && /^brokly-offline-v\d+$/.test(data)) worker = data;
      clearTimeout(timer);
      channel.port1.close();
    };
    controller.postMessage('BROKLY_VERSION', [channel.port2]);
  } catch {
    /* unavailable in restricted browser contexts */
  }
}

export function profileFailure(status: number) {
  if (!status) return 'network';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 406) return 'missing or inaccessible profile';
  if (status >= 500) return 'server';
  if ([408, 429].includes(status)) return 'busy';
  return 'invalid response';
}

export function retryDelay(failure: string, count: number) {
  return ['network', 'timeout', 'server', 'busy'].includes(failure) && count < 3
    ? 2000 * 2 ** count
    : null;
}

// Includes waiting for the SDK auth lock, headers, body and JSON parsing.
// A suspended WebKit request may ignore abort, so settle independently as well.
export async function deadline<T>(work: (signal: AbortSignal) => PromiseLike<T>, ms: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          resolve(null);
          controller.abort();
        }, ms);
      }),
      work(controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
