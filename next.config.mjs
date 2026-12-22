import { imageHosts } from './image-hosts.config.mjs';

// Unique per deploy, not only per commit: redeploying the same commit still gets a new id. Written back to process.env so
// every build worker (and the server and browser bundles) gets the same value.
if (!process.env.BROKLY_BUILD_ID) {
  const sha = (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 12);
  const deploy = (process.env.VERCEL_DEPLOYMENT_ID || '').replace(/^dpl_/, '').slice(0, 10) || Date.now().toString(36);
  process.env.BROKLY_BUILD_ID = process.env.BUILD_ID || (sha ? `${sha}-${deploy}` : deploy);
}

const NO_STORE = [{ key: 'Cache-Control', value: 'no-store, max-age=0' }];

/** @type {import('next').NextConfig} */
const nextConfig = {
  distDir: process.env.DIST_DIR || '.next',
  outputFileTracingRoot: process.cwd(),
  poweredByHeader: false,
  // The build an open app is running. It compares this with /api/version to notice a new deploy.
  env: {
    NEXT_PUBLIC_BUILD_ID: process.env.BROKLY_BUILD_ID,
  },
  serverExternalPackages: [
    '@supabase/ssr',
    '@supabase/supabase-js',
    '@supabase/auth-js',
    '@supabase/realtime-js',
    '@supabase/storage-js',
    '@supabase/functions-js',
  ],
  eslint: {
    ignoreDuringBuilds: true,
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  images: {
    remotePatterns: imageHosts,
    minimumCacheTTL: 60,
    qualities: [75, 85, 100],
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'X-DNS-Prefetch-Control',
            value: 'on',
          },
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(self)',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
        ],
      },
      // Files that decide which version a phone runs must never come from an HTTP cache.
      { source: '/sw.js', headers: [...NO_STORE, { key: 'Service-Worker-Allowed', value: '/' }] },
      { source: '/manifest.webmanifest', headers: NO_STORE },
      { source: '/offline.html', headers: NO_STORE },
      { source: '/api/version', headers: NO_STORE },
      { source: '/api/app-version', headers: NO_STORE },
    ];
  },
  webpack(
    config,
    {
      dev: dev
    }
  ) {
    if (dev) {
      config.module.rules.push({
        test: /\.(jsx|tsx)$/,
        exclude: [/node_modules/],
        use: [{
          loader: '@dhiwise/component-tagger/nextLoader',
        }],
      });
      const ignoredPaths = (process.env.WATCH_IGNORED_PATHS || '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      config.watchOptions = {
        ignored: ignoredPaths.length
          ? ignoredPaths.map((p) => `**/${p.replace(/^\/+|\/+$/g, '')}/**`)
          : undefined,
      };
    }
    return config;
  },
};
export default nextConfig;