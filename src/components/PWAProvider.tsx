'use client';
import React, { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { toast } from 'sonner';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function PWAProvider() {
  const [standalone, setStandalone] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [showBanner, setShowBanner] = useState(false);
  const [iosInstall, setIosInstall] = useState(false);

  useEffect(() => {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (navigator as { standalone?: boolean }).standalone === true;
    setStandalone(isStandalone);

    // Register service worker & force immediate update check so mobile PWAs never run stale bundles
    if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
      // A new version took over. Never reload the page by itself (it threw people out of whatever they were
      // doing, on every deploy): offer a one-tap refresh instead and keep working until they choose.
      let notified = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (notified) return;
        notified = true;
        toast('A new version is ready', {
          description: 'Refresh when you reach a good stopping point.',
          duration: Infinity,
          action: { label: 'Refresh', onClick: () => window.location.reload() },
        });
      });
      navigator.serviceWorker
        .register(`/sw.js?v=${process.env.NEXT_PUBLIC_BUILD_ID || 'dev'}`, { updateViaCache: 'none' })
        .then((reg) => {
          reg.update().catch(() => {});
          if (reg.waiting) {
            reg.waiting.postMessage('SKIP_WAITING');
          }
          reg.addEventListener('updatefound', () => {
            const nw = reg.installing;
            if (!nw) return;
            nw.addEventListener('statechange', () => {
              if (nw.state === 'installed' && navigator.serviceWorker.controller) {
                nw.postMessage('SKIP_WAITING');
              }
            });
          });
        })
        .catch(() => {});
    }

    // An installed app can stay open for days on a phone and keep running an OLD version: the service worker updates in the
    // background, but the page already on screen never reloads. So: whenever the app comes back to the foreground (and every
    // 10 minutes while it is open) ask the server which build is live. If it is newer, reload ONCE, but only when that cannot
    // lose work (nothing is being typed and no popup / dialog is open, e.g. the post-call popup). Otherwise offer a Refresh.
    const mine = process.env.NEXT_PUBLIC_BUILD_ID || 'dev';
    let buildTimer: ReturnType<typeof setInterval> | undefined;
    let buildToast = false;
    const busy = () => {
      const a = document.activeElement as HTMLElement | null;
      const typing = !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable);
      return typing || document.body.classList.contains('modal-open') || !!document.querySelector('[role="dialog"]');
    };
    const checkBuild = async (reloadIfSafe: boolean) => {
      if (mine === 'dev' || process.env.NODE_ENV !== 'production') return;
      try {
        const res = await fetch('/api/app-version', { cache: 'no-store' });
        if (!res.ok) return;
        const live = String((await res.json())?.build || '');
        if (!live || live === 'dev' || live === mine) return;
        const key = `brokly:reloaded:${live}`;
        let already = false;
        try {
          already = sessionStorage.getItem(key) === '1';
        } catch {}
        if (reloadIfSafe && !already && !busy()) {
          try {
            sessionStorage.setItem(key, '1');
          } catch {}
          window.location.reload();
          return;
        }
        if (!buildToast) {
          buildToast = true;
          toast('A new version is ready', {
            description: 'Tap Refresh to update the app.',
            duration: Infinity,
            action: { label: 'Refresh', onClick: () => window.location.reload() },
          });
        }
      } catch {
        /* offline: try again later */
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void checkBuild(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    void checkBuild(true);
    buildTimer = setInterval(() => {
      if (document.visibilityState === 'visible') void checkBuild(false);
    }, 10 * 60 * 1000);

    // Hook the Android/Chromium install prompt
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
      setShowBanner(true);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);

    // iOS needs "Add to Home Screen" instructions
    const ua = navigator.userAgent;
    const isIOS = /iphone|ipad|ipod/i.test(ua);
    const isSafari = /safari/i.test(ua) && !/crios|fxios|edgios|opios/i.test(ua);
    if (!isStandalone && isIOS && isSafari) {
      setIosInstall(true);
      setShowBanner(true);
    }

    // Single named handler per event (previously a second anonymous
    // 'appinstalled' listener was added but never removed — listener leak).
    const onInstalled = () => {
      setShowBanner(false);
      setInstallPrompt(null);
    };
    window.addEventListener('appinstalled', onInstalled);

    // Keep the Toaster clear of the iOS home indicator in standalone mode
    document.documentElement.classList.toggle('is-standalone', isStandalone);

    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (buildTimer) clearInterval(buildTimer);
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  if (standalone) return null;
  if (!showBanner) return null;
  if (!installPrompt && !iosInstall) return null;

  const handleInstall = async () => {
    if (installPrompt) {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice.outcome === 'accepted') setShowBanner(false);
    }
  };

  return (
    <div className="fixed bottom-20 inset-x-4 z-[60] sm:hidden lg:hidden md:hidden">
      <div className="flex items-start gap-3 rounded-2xl border border-border bg-card/95 backdrop-blur p-3 shadow-lg shadow-black/10 text-sm">
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-foreground">Install Brokly</p>
          {iosInstall ? (
            <p className="text-muted-foreground text-xs mt-0.5 leading-relaxed">
              Tap the <span className="font-semibold text-foreground">Share</span> icon in Safari,
              then choose “Add to Home Screen”.
            </p>
          ) : (
            <p className="text-muted-foreground text-xs mt-0.5 leading-relaxed">
              Add Brokly to your home screen for a faster, app-like experience.
            </p>
          )}
        </div>
        {!iosInstall && (
          <button
            onClick={handleInstall}
            className="inline-flex items-center gap-1.5 shrink-0 px-3 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold active:scale-95 transition-transform"
          >
            <Download size={14} />
            Install app
          </button>
        )}
        <button
          onClick={() => setShowBanner(false)}
          aria-label="Dismiss"
          className="shrink-0 p-1.5 rounded-full text-muted-foreground hover:bg-border active:scale-95 transition-transform"
        >
          <X size={16} />
        </button>
      </div>
    </div>
  );
}
