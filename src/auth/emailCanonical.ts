/**
 * Canonicalise an email address so that two spellings of the *same* mailbox
 * compare equal.
 *
 * Why this exists: one real mailbox can be turned into unlimited distinct
 * addresses. Gmail (and most large providers) deliver `bob+c1@gmail.com`,
 * `bob+c2@gmail.com`, and — for Gmail — `b.o.b@gmail.com` all to the single
 * inbox `bob@gmail.com`. A spammer holding five real accounts therefore
 * registers hundreds of sign-ups, each a different string that slips past the
 * plain "email already exists" check and the disposable-domain test. The
 * observed wave (`mansurkurtaran5+…@gmail.com`, `ma.n.su.r.k.u.r.ta.r.an.5+…@gmail.com`,
 * `alacatarik17.7+…`, …) is exactly this: a handful of mailboxes, each minting a
 * long tail of `+tag` and dotted aliases.
 *
 * Normalisation applied here:
 *  - Lower-case, trimmed (callers already do it; done again for safety).
 *  - Strip a `+tag` sub-address from the local part. The `+` sub-address
 *    convention is near-universal and never names a *different* mailbox, so a
 *    provider that treated `a+x` and `a+y` as two people would itself be an
 *    abuse vector. Stripping it everywhere is the safe direction.
 *  - For Gmail and Google-hosted mail only, additionally strip dots from the
 *    local part (`googlemail.com` is also folded to `gmail.com`). Dots are left
 *    intact for every other domain because they ARE significant there —
 *    `first.last@company.com` is a different person from `firstlast@company.com`.
 *
 * This is used to detect duplicates, NOT to identify a user: an account's
 * stored `email` stays exactly what the person typed so mail still reaches them.
 */

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/** Split into lower-cased local part and domain, or nulls when it is not an address. */
function split(email: string): { local: string; domain: string } | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return { local: email.slice(0, at), domain: email.slice(at + 1).trim().toLowerCase() };
}

/**
 * The canonical form of `email`, or null for an empty/malformed value. Two
 * addresses that reach the same inbox canonicalise to the same string here.
 */
export function canonicalEmail(email: string | null | undefined): string | null {
  const raw = String(email ?? "").trim().toLowerCase();
  if (!raw) return null;
  const parts = split(raw);
  if (!parts) return null;

  let { local, domain } = parts;

  // Drop a `+tag` sub-address (`bob+news` → `bob`). Keep at least one character
  // before the `+` so a pathological `+x@` is not reduced to nothing.
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);

  // Gmail: dots are cosmetic; googlemail.com is an alias of gmail.com.
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }

  if (!local || !domain) return null;
  return `${local}@${domain}`;
}

/**
 * Whether `a` and `b` are the same mailbox under {@link canonicalEmail}. A null
 * on either side is never equal — two accounts with no email are not "the same".
 */
export function sameMailbox(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = canonicalEmail(a);
  const cb = canonicalEmail(b);
  return ca !== null && ca === cb;
}
