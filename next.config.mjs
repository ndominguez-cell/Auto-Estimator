import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Pin the tracing root to this repo. A package-lock.json further up the tree
  // (e.g. in the home directory) otherwise becomes the inferred root, and
  // OpenNext bundles from the traced file list.
  outputFileTracingRoot: path.dirname(fileURLToPath(import.meta.url)),
  images: {
    // The Worker has no Cloudflare Images binding, so Next's optimizer cannot
    // run there (/_next/image fails with "env.IMAGES binding is not defined").
    // The only images are a small logo and Google avatars; serve them as-is.
    unoptimized: true,
    remotePatterns: [{ protocol: 'https', hostname: 'lh3.googleusercontent.com' }],
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
  // Next.js 16 builds with Turbopack. `npm run build` is plain `next build`.
  // Do not add `--webpack` unless a `webpack` function comes back: Next 16
  // refuses to start Turbopack when that function is set, and the old hook
  // (a Vercel Edge `node:async_hooks` shim) is gone. This Worker has no Edge
  // middleware and runs the Node.js runtime under `nodejs_compat`.
};

export default nextConfig;
