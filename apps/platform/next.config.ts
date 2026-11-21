import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

// Rewrites are resolved when the app is built and started, so API_URL must be set then.
// It is the API's internal address (server to server), never exposed to the browser.
const apiUrl = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/+$/, '');

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // Internal workspace packages ship TypeScript source; Next compiles them.
  transpilePackages: ['@gym/api-client', '@gym/validation'],
  async rewrites() {
    // TD-026: the browser only talks to this app's origin; Next.js forwards API calls.
    // Only the Super Admin API is reachable through this proxy; its session cookie is
    // host-only for this app and has a different name from the dashboard's.
    return [{ source: '/api/v1/platform/:path*', destination: `${apiUrl}/v1/platform/:path*` }];
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
