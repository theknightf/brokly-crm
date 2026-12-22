/** Types and safe access for the inline recovery script (see bootScript.ts). */
export interface DiagEntry {
  t: number;
  build: string;
  type: string;
  action: string;
  route: string;
  sw: string;
  ios: string;
  standalone: boolean;
  online: boolean;
}

export interface BroklyRuntime {
  build: string;
  coldStart: boolean;
  navigate: ((path: string) => void) | null;
  leaving: boolean;
  markHydrated: () => void;
  isBusy: () => boolean;
  isChunkError: (e: unknown) => boolean;
  recover: (type: string) => void;
  repair: () => void;
  signOut: () => void;
  checkVersion: () => Promise<void>;
  log: (type: string, action: string) => void;
  swState: () => string;
  diagnostics: () => DiagEntry[];
}

declare global {
  interface Window {
    __brokly?: BroklyRuntime;
  }
}

export const BUILD_ID = process.env.NEXT_PUBLIC_BUILD_ID || 'dev';

export function brokly(): BroklyRuntime | undefined {
  return typeof window === 'undefined' ? undefined : window.__brokly;
}

/** Same as the repair button. Falls back to a plain reload if the inline script never ran. */
export function repairApp() {
  const b = brokly();
  if (b) b.repair();
  else if (typeof window !== 'undefined') window.location.reload();
}
