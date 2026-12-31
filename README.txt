GenDrop on Vercel

Put index.html, styles.css and app.js next to this file (project root).
In app.js replace the API_BASE block with:  const API_BASE = '';
Remove the <script data-pplx-inline-edit> block from the end of index.html.
Do NOT upload server.js.

Vercel env vars: ADMIN_PASSWORD, SESSION_SECRET (long random string).
Storage: Vercel dashboard > Storage > add Upstash Redis (adds KV_REST_API_URL / KV_REST_API_TOKEN).
Optional: TZ_OFFSET_HOURS (default 3) sets the daily-limit day boundary.
