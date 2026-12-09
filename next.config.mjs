// Plain .mjs, not .ts, so running the built app never needs TypeScript.
// Security headers (CSP with a per-request nonce, and the rest) come from proxy.ts.

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  // Everything is dynamic and per-person: nothing to cache on disk at run time,
  // which matters under NixOS, where the app's folder is read-only.
  serverExternalPackages: ['pg'],
};

export default nextConfig;
