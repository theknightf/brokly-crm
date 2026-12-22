# Installed app (PWA): updates and recovery

Why this exists: until December 2026 the installed iPhone app could freeze, run an old version or show the wrong page,
and only deleting and reinstalling it helped.

## What was wrong

1. The service worker saved the HTML of `/` and answered **any** page load that failed or took over 8 seconds with it.
   The address said `/leads/...`, the screen showed Home. After a deploy that saved HTML was also the old version.
2. The "never hang" timeouts were longer than people wait, and a failed profile read replaced the profile with nothing,
   which the home page shows as an endless skeleton. When the token could not be renewed, queries ran as an anonymous
   visitor and came back empty.
3. iOS suspends timers in the background, so the 60-second timer that triggered "reload after coming back" never fired.
4. Nothing handled a JS file that a newer deploy had removed.

## The parts

| Part | File |
| --- | --- |
| Service worker: push + offline page only, caches nothing else | `public/sw.js`, `public/offline.html` |
| Version check, chunk / hydration recovery, repair screen, diagnostics | `src/lib/pwa/bootScript.ts` (inlined in `<head>`) |
| Live build id | `/api/version` (`/api/app-version` is the old name, still polled by old phones) |
| Session check that tells "signed out" from "no network" | `checkSession()` in `src/lib/supabase/client.ts` |
| Last page, loading watchdog | `src/components/pwa/AppRuntime.tsx`, `src/lib/lastRoute.ts` |

## Rules

- Do not cache pages, RSC, `/api` or JS in the service worker. `/_next/static` is already immutable in the HTTP cache.
- Keep the worker at `/sw.js`. Never unregister it: that can drop push subscriptions.
- A failed request is not a sign-out and not an empty profile.
- An automatic reload goes through `allowReload()` in the boot script, so it cannot loop.

## Diagnostics

Each recovery writes one `[pwa-recovery]` line to the server log and keeps the last 20 on the phone (Settings → App
version). Fields: build, type, action, route with ids masked, service worker state, iOS version, standalone, online.
