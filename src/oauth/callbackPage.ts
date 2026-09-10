/**
 * The page a browser lands on when an OAuth login finishes.
 *
 * Shared because the redirect can arrive at either of two servers: brouter's own
 * `/api/oauth/callback` for providers that accept its public origin, or the
 * temporary loopback listener in `loopback.ts` for the ones that pin a redirect to
 * a fixed port. Same moment in the same flow, so it should look the same.
 */
export function callbackPage(ok: boolean, message: string): string {
  const color = ok ? "#22c55e" : "#ef4444";
  const title = ok ? "Signed in" : "Sign-in failed";
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{background:#0f1117;color:#e5e7eb;font:15px/1.6 system-ui,sans-serif;display:flex;
align-items:center;justify-content:center;height:100vh;margin:0}
.card{background:#171a23;border:1px solid #262b38;border-radius:12px;padding:32px 40px;text-align:center;max-width:420px}
h1{color:${color};font-size:20px;margin:0 0 8px}p{margin:0;color:#9ca3af}</style></head>
<body><div class="card"><h1>${title}</h1><p>${escapeHtml(message)}</p></div>
<script>setTimeout(function(){window.close()},${ok ? 2500 : 8000})</script></body></html>`;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!
  );
}
