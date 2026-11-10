/**
 * Detect throwaway / disposable email addresses, so a bot cannot mint endless
 * accounts by rotating free inbox services.
 *
 * Two layers, because both are cheap and neither is complete on its own:
 *
 * 1. A literal set of domains seen most often in the wild (guerrillamail,
 *    mailinator, yopmail, …). Exact after lower-casing the domain.
 * 2. A set of *keyword fragments* — `guerrillamail`, `tempmail`, `10minute`,
 *    `disposable`, … — matched as a substring of the domain. These services
 *    launch new domains constantly (`guerrillamailblock.com`, `.net`, `.co`, …),
 *    and a keyword catches the family even when a specific host-is not listed.
 *
 * The operator can add their own domains through the `blockedEmailDomains`
 * setting (see {@link extraBlockedDomains}); those are exact domain matches.
 *
 * This is one layer of defence, not the only one. It runs alongside Turnstile
 * and email-verification gating (see portal `/register`); the point here is to
 * stop the lowest-effort attack — a script pointed at a disposable-inbox API.
 */

/**
 * Domains that exist only to hand out throwaway addresses. Compared exactly to
 * the part after `@`, lower-cased.
 */
const DISPOSABLE_DOMAINS = new Set<string>([
  // Guerrilla Mail family (the one in the observed attack).
  "guerrillamail.com",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamail.biz",
  "guerrillamail.de",
  "guerrillamailblock.com",
  "sharklasers.com",
  "grr.la",
  "spam4.me",
  "pokemail.net",
  // Mailinator family.
  "mailinator.com",
  "mailinator.net",
  "mailinator2.com",
  "notmailinator.com",
  "reallymymail.com",
  "safetymail.info",
  "spamherelots.com",
  "spamhereplease.com",
  "thisisnotmyrealemail.com",
  // YOPmail.
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
  "cool.fr.nf",
  "jetable.fr.nf",
  // 10-minute style.
  "10minutemail.com",
  "10minutemail.net",
  "10minutemail.org",
  "10minutemail.co.za",
  "10minutemailbox.com",
  "10minutemailer.com",
  "tempmail.com",
  "temp-mail.org",
  "temp-mail.io",
  "tempmail.dev",
  "tempmail.net",
  "tempmailo.com",
  "throwawaymail.com",
  "trashmail.com",
  "trashmail.net",
  "trashmail.org",
  "trash-mail.com",
  "maildrop.cc",
  "mailnesia.com",
  "mailcatch.com",
  "mytemp.email",
  "mohmal.com",
  "getnada.com",
  "dispostable.com",
  "fakeinbox.com",
  "harakirimail.com",
  "spamgourmet.com",
  "spambox.us",
  "mailexpire.com",
  "emailondeck.com",
  "mailtemp.info",
  "incognitomail.com",
  "burnermail.io",
  "tempr.email",
  "discard.email",
  "discardmail.com",
  "emailfake.com",
  "generator.email",
  "emailnator.com",
  "cosmorph.com",
  "lookugly.com",
  "deadaddress.com",
  "e4ward.com",
  "anonbox.net",
  "mailnull.com",
  "spamevader.com",
  "throwam.com",
  "jetable.org",
  "mailforspam.com",
  "nospamfor.us",
  "nospam.ze.tc",
  "trbn.info",
  "meltmail.com",
]);

/**
 * Keyword fragments. Any domain whose host *contains* one of these is treated
 * as disposable. Deliberately specific so they do not false-positive a real
 * domain: `tempmail`, `10minute`, `guerrilla`, … are not substrings of any
 * legitimate mailbox provider.
 */
const DISPOSABLE_KEYWORDS = [
  "guerrilla",
  "mailinator",
  "tempmail",
  "temp-mail",
  "10minute",
  "10-minutemail",
  "throwaway",
  "throwam",
  "disposable",
  "trashmail",
  "trash-mail",
  "yopmail",
  "fakeinbox",
  "mohmal",
  "mailnesia",
  "minuteinbox",
  "hourmail",
  "getnada",
  "emailfake",
  "tempinbox",
  "spambox",
  "maildrop",
  "burnermail",
  "nospam",
  "wegwerfmail",
  "discardmail",
  "discard.email",
];

/** Lower-case the domain, tolerating a missing `@` or an empty value. */
function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return "";
  return email.slice(at + 1).trim().toLowerCase();
}

/**
 * True when `email` is a known (or family-obvious) disposable address.
 *
 * `extraDomains` lets the operator's `blockedEmailDomains` setting add exact
 * matches: they are lower-cased and compared the same way as the built-in set.
 * A blank value is never blocked.
 */
export function isDisposableEmail(email: string, extraDomains: Iterable<string> = []): boolean {
  const domain = domainOf(email);
  if (!domain) return false;

  // Exact match against the built-in set or the operator's list.
  if (DISPOSABLE_DOMAINS.has(domain)) return true;
  for (const raw of extraDomains) {
    const extra = String(raw).trim().toLowerCase();
    if (extra && domain === extra) return true;
  }

  // Family match: the host carries a disposable-service keyword.
  for (const kw of DISPOSABLE_KEYWORDS) {
    if (domain.includes(kw)) return true;
  }
  return false;
}

/** Parse a comma/whitespace-separated setting into a domain list (empty → []). */
export function parseBlockedDomains(value: string | undefined | null): string[] {
  return String(value ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

/**
 * Whether `email`'s domain passes an allow-list. An empty list means "no
 * restriction" (true for any valid address).
 *
 * A listed domain also covers its subdomains (`example.com` allows
 * `mail.example.com`), which matches how a provider like Google hands out
 * addresses under `google.com` while most people use `gmail.com`. A leading `@`
 * on a listed entry is tolerated.
 */
export function emailDomainAllowed(email: string, allow: Iterable<string>): boolean {
  const allowed = [...allow];
  if (!allowed.length) return true;
  const domain = domainOf(email);
  if (!domain) return false;
  for (const raw of allowed) {
    const entry = String(raw).trim().toLowerCase().replace(/^@/, "");
    if (!entry) continue;
    if (domain === entry || domain.endsWith(`.${entry}`)) return true;
  }
  return false;
}
