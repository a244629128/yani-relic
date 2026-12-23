/** @type {import('next').NextConfig} */
const isDev = process.env.NODE_ENV !== "production";

// Strict, opinionated CSP. Next/font + Google Fonts need fonts.googleapis.com and fonts.gstatic.com.
// In dev, Next.js needs 'unsafe-eval' for HMR/RSC; we relax only in dev.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' https://va.vercel-scripts.com https://www.paypal.com https://www.paypalobjects.com${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https://images.unsplash.com https://*.supabase.co https://lh3.googleusercontent.com https://www.paypalobjects.com",
  "media-src 'self' https://www.tiktok.com https://*.supabase.co",
  // Browser uploads files directly to Supabase Storage via signed URLs.
  // PayPal SDK posts to its own analytics + order endpoints from the browser.
  "connect-src 'self' https://*.supabase.co https://www.paypal.com https://www.sandbox.paypal.com" +
    (isDev ? " ws: http: https:" : ""),
  "frame-src https://www.tiktok.com https://www.depop.com https://www.paypal.com https://www.sandbox.paypal.com",
  // Safari treats popups + frames slightly differently; PayPal SDK
  // sometimes uses child workers in iframes. Mirror frame-src for
  // both child-src and worker-src so Safari has nothing to complain
  // about. blob: is needed by PayPal SDK for some worker setups.
  "child-src https://www.paypal.com https://www.sandbox.paypal.com",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  // PayPal mobile sometimes uses a same-window form submission as a
  // popup fallback. Block-by-default would break checkout silently
  // (the "page flashes and nothing happens" symptom on iOS Safari).
  "form-action 'self' https://www.paypal.com https://www.sandbox.paypal.com",
  "base-uri 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
  },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
];

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  images: {
    // Vercel's image-optimization quota ran out (402 OPTIMIZED_IMAGE_REQUEST_PAYMENT_REQUIRED);
    // serve photos straight from Supabase. Uploads are already resized to ~1600px on save.
    unoptimized: true,
    remotePatterns: [
      { protocol: "https", hostname: "images.unsplash.com" },
      // Supabase Storage public URLs (e.g. https://<project>.supabase.co/storage/v1/object/public/relics/...)
      { protocol: "https", hostname: "*.supabase.co" },
      // Google Drive public image links (https://lh3.googleusercontent.com/d/<fileId>)
      { protocol: "https", hostname: "lh3.googleusercontent.com" },
    ],
  },
  // Stop Next/webpack from picking up Playwright screenshots as file changes.
  webpack: (config) => {
    config.watchOptions = {
      ...(config.watchOptions || {}),
      ignored: [
        "**/node_modules/**",
        "**/.git/**",
        "**/.next/**",
        "**/.playwright-mcp/**",
        "**/*.png",
      ],
    };
    return config;
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
