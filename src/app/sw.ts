/// <reference lib="webworker" />
import {
  Serwist,
  NetworkFirst,
  StaleWhileRevalidate,
  CacheFirst,
  NetworkOnly,
  ExpirationPlugin,
} from "serwist";

declare const self: ServiceWorkerGlobalScope;
declare const __PRECACHE_MANIFEST__: { url: string; revision: string }[];

const LEGACY_CLASSIC_CACHES = [
  "pages-cache",
  "js-chunks-cache",
  "assets-cache",
  "static-cache",
];

const serwist = new Serwist({
  precacheEntries: __PRECACHE_MANIFEST__,
  precacheOptions: {
    cleanupOutdatedCaches: true,
  },
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: false,
  runtimeCaching: [
    {
      matcher: ({ request }) => request.mode === "navigate",
      handler: new NetworkFirst({
        cacheName: "solo-v2-pages",
        networkTimeoutSeconds: 3,
      }),
    },
    {
      matcher: ({ url }) => url.pathname.startsWith("/jazz") || url.pathname.startsWith("/api"),
      handler: new NetworkOnly(),
    },
    {
      matcher: ({ url }) =>
        url.pathname.includes("jazz_wasm_") || url.pathname.includes("jazz-broker-worker"),
      handler: new CacheFirst({
        cacheName: "solo-v2-jazz-runtime",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 6,
            maxAgeSeconds: 60 * 60 * 24 * 30,
          }),
        ],
      }),
    },
    {
      matcher: ({ url }) => url.pathname.startsWith("/_next/static/chunks/"),
      handler: new StaleWhileRevalidate({
        cacheName: "solo-v2-js-chunks",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 100,
            maxAgeSeconds: 60 * 60 * 24 * 7,
          }),
        ],
      }),
    },
    {
      matcher: ({ request }) =>
        request.destination === "image" ||
        request.destination === "font",
      handler: new CacheFirst({
        cacheName: "solo-v2-assets",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 100,
            maxAgeSeconds: 60 * 60 * 24 * 30,
          }),
        ],
      }),
    },
    {
      matcher: ({ request }) =>
        request.destination === "style" ||
        request.destination === "script",
      handler: new NetworkFirst({
        cacheName: "solo-v2-static",
        networkTimeoutSeconds: 3,
      }),
    },
  ],
  fallbacks: {
    entries: [
      {
        url: "/chat",
        matcher: ({ request }) => request.destination === "document",
      },
    ],
  },
});

serwist.addEventListeners();

// Remove caches left behind by the Classic app on the same origin.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all(LEGACY_CLASSIC_CACHES.map((name) => caches.delete(name))).then(() => undefined),
  );
});
