/** Read-only: what does the local DB know about the grokcli connections? */
import { getAllConnections } from "../src/store/repos.js";
for (const c of getAllConnections()) {
  if (!/grok/i.test(c.provider)) continue;
  const creds: any = c.credentials ?? {};
  console.log(JSON.stringify({
    id: c.id,
    provider: c.provider,
    label: c.label,
    enabled: c.enabled,
    hasCredentials: c.hasCredentials,
    cooldownUntil: c.cooldownUntil,
    lastError: c.lastError ? String(c.lastError).slice(0, 120) : null,
    credKeys: Object.keys(creds),
    expiresAt: creds.expiresAt ?? null,
    expired: creds.expiresAt ? new Date(creds.expiresAt) < new Date() : null,
    enabledModels: (c.models ?? []).filter((m: any) => m.enabled !== false).map((m: any) => m.id),
    stats: c.stats,
  }, null, 2));
}