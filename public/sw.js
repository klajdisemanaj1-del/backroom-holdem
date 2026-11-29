'use strict';
/* Poker888 service worker. It lets phones install the site as an app.
   It never stores or touches game data: pages always load fresh from the server,
   and only when there is no internet does it show a "no connection" screen. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return; // everything else (game data, live updates) goes straight to the server
  e.respondWith(fetch(e.request).catch(offlinePage));
});

function offlinePage() {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0a0c"><title>Poker888</title>
<style>
html,body{height:100%;margin:0;background:#0a0a0c;color:#f4efe9;font:16px/1.45 -apple-system,system-ui,sans-serif}
main{min-height:100%;display:grid;place-content:center;gap:14px;text-align:center;padding:24px}
h1{margin:0;font:400 54px/1 Georgia,serif;color:#e8293f}
p{margin:0;color:#a89fa2}
a{justify-self:center;margin-top:8px;padding:12px 22px;border-radius:12px;border:1.5px solid #e8293f;color:#ff4d61;text-decoration:none;font-weight:700;letter-spacing:.06em;text-transform:uppercase;font-size:14px}
</style></head><body><main>
<h1>Poker888</h1>
<p>No internet connection.<br>Pa lidhje interneti.</p>
<a href="/">Try again / Provo perseri</a>
</main></body></html>`;
  return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
