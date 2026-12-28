import React from 'react';
import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import { Toaster } from 'sonner';
import { AuthProvider } from '@/contexts/AuthContext';
import { LanguageProvider } from '@/contexts/LanguageContext';
import { ThemeProvider } from '@/contexts/ThemeContext';
import { PWAProvider } from '@/components/PWAProvider';
import { AppRuntime } from '@/components/pwa/AppRuntime';
import { bootScript } from '@/lib/pwa/bootScript';
import { BUILD_ID } from '@/lib/pwa/broklyRuntime';
import { MobileTableLabeler } from '@/components/MobileTableLabeler';
import NativeCallTrackerProvider from '@/components/NativeCallTrackerProvider';
import '../styles/tailwind.css';

// The font files live in the project: `next/font/google` downloads them on every build, and a bad answer from Google
// Fonts failed a production deploy. Each file is the variable font, so one file covers all the weights.
const plusJakartaSans = localFont({
  src: './fonts/plus-jakarta-sans-latin.woff2',
  weight: '400 800',
  variable: '--font-plus-jakarta-sans',
  display: 'swap',
});

const fraunces = localFont({
  src: './fonts/fraunces-latin.woff2',
  weight: '400 700',
  variable: '--font-fraunces',
  display: 'swap',
  adjustFontFallback: 'Times New Roman',
});

const jetbrainsMono = localFont({
  src: './fonts/jetbrains-mono-latin.woff2',
  weight: '400 500',
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  viewportFit: 'cover',
  themeColor: '#0F1115',
};

export const metadata: Metadata = {
  title: 'Brokly — Real estate CRM for modern teams',
  description:
    'Brokly helps real estate teams capture leads, track follow-ups, and close more deals from one simple dashboard.',
  manifest: '/manifest.webmanifest',
  applicationName: 'Brokly',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Brokly',
  },
  formatDetection: {
    telephone: false,
  },
  icons: {
    icon: [
      { url: '/favicon-v2.png', type: 'image/png' },
      { url: '/icons/icon-192-v2.png', type: 'image/png', sizes: '192x192' },
      { url: '/icons/icon-512-v2.png', type: 'image/png', sizes: '512x512' },
    ],
    apple: [{ url: '/icons/apple-touch-icon-v2.png', sizes: '180x180', type: 'image/png' }],
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${plusJakartaSans.variable} ${fraunces.variable} ${jetbrainsMono.variable}`}>
      <head>
        {/* First on the page: recovery must work even when no other script loads. */}
        <script dangerouslySetInnerHTML={{ __html: bootScript(BUILD_ID, process.env.NODE_ENV === 'production') }} />
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var k='brokly_theme';var p=localStorage.getItem(k)||'system';var d=p==='dark'||(p==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);if(d)document.documentElement.classList.add('dark');}catch(e){}})();`,
          }}
        />
      </head>
      <body className={plusJakartaSans.className}>
        <AuthProvider>
          <LanguageProvider>
            <ThemeProvider>
              {children}
              <AppRuntime />
              <Toaster position="bottom-right" richColors closeButton />
            </ThemeProvider>
          </LanguageProvider>
        </AuthProvider>
        <PWAProvider />
        <MobileTableLabeler />
        <NativeCallTrackerProvider />

        <script
          type="module"
          async
          src="https://static.rocket.new/rocket-web.js?_cfg=https%3A%2F%2Frealtyflow2204back.builtwithrocket.new&_be=https%3A%2F%2Fappanalytics.rocket.new&_v=0.1.20"
        />
        <script type="module" defer src="https://static.rocket.new/rocket-shot.js?v=0.0.2" />
      </body>
    </html>
  );
}
