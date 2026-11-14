/**
 * Transactional email for the portal, built on the builtin {@link sendMail}.
 *
 * Everything routes through here so the templates, the "is email configured?"
 * check, and the send-and-log behaviour live in one place. When SMTP is not
 * configured, {@link isEmailConfigured} is false and callers skip the email
 * rather than failing an action — a deployment with no mail server still works,
 * it just cannot verify addresses or send reset codes.
 *
 * Sends are best-effort and never throw into a request: a relay outage must not
 * fail a signup, so the caller decides what to do when {@link sendVerification}
 * or {@link sendPasswordReset} resolves false.
 */
import { randomUUID } from "node:crypto";
import { sendMail, type SmtpConfig } from "../net/smtp.js";
import { resolvedSmtp, resolvedPublicUrl, brandName, getSettings } from "../settings.js";
import {
  enqueueBroadcast,
  dueBroadcastRows,
  markBroadcastSent,
  markBroadcastFailed,
  getBroadcastBatch,
  broadcastSentToday,
} from "../store/broadcastQueue.js";

export function isEmailConfigured(): boolean {
  return resolvedSmtp().configured;
}

/**
 * Pick a message by locale from an English / Chinese / Vietnamese triple. A null
 * or unknown locale falls back to English, so an account that never chose a
 * language — and every admin-side mail (test, broadcast) — reads as before.
 */
function pick(locale: string | null | undefined, en: string, zh: string, vi: string): string {
  if (locale === "zh") return zh;
  if (locale === "vi") return vi;
  return en;
}

/** Send one mail; returns true on success, false (logged) on any failure. */
async function deliver(to: string, subject: string, text: string, html: string): Promise<boolean> {
  const smtp = resolvedSmtp();
  if (!smtp.configured) return false;

  const config: SmtpConfig = {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    user: smtp.user,
    pass: smtp.pass,
  };

  try {
    await sendMail(config, { from: smtp.from, to, subject, text, html });
    return true;
  } catch (error: any) {
    console.warn(`[mail] Failed to send "${subject}" to ${to}: ${error.message}`);
    return false;
  }
}

/** Send an admin a test message, surfacing the real SMTP error to the caller. */
export async function sendTest(to: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const smtp = resolvedSmtp();
  if (!smtp.configured) return { ok: false, error: "SMTP is not configured. Set a host first." };
  const config: SmtpConfig = {
    host: smtp.host, port: smtp.port, secure: smtp.secure, user: smtp.user, pass: smtp.pass,
  };
  try {
    await sendMail(config, {
      from: smtp.from,
      to,
      subject: `${brandName()} — SMTP test`,
      text: `This is a test message from ${brandName()}. If you received it, your SMTP settings work.`,
      html: layout(brandName(), "SMTP test", `<p>If you can read this, your SMTP settings work. 🎉</p>`),
    });
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: error.message };
  }
}

/**
 * Send one admin-composed message to a list of recipients.
 *
 * Two body formats share this path. Plain text (`html: false`, the default) is
 * escaped and rendered into the branded shell with newlines kept. Rich HTML
 * (`html: true`, from the dashboard's composer) is inserted as-is — the admin
 * built it and the composer already produces email-safe markup — but it still
 * goes through {@link sanitizeBroadcastHtml}, because a compromised admin
 * session must not be able to put a `<script>` into mail served by the relay's
 * reputation. Rich bodies carry their own heading, so the shell's subject line
 * is left out rather than repeating the subject at the top of the card.
 *
 * Sends are sequential (one connection reused per address would be nicer, but
 * keeping it simple avoids a half-open relay), each wrapped so one bad address
 * does not abort the run. Returns per-recipient success so the admin sees who
 * it reached.
 */
export async function sendBroadcast(
  recipients: string[],
  subject: string,
  body: string,
  opts: { html?: boolean } = {}
): Promise<{ sent: number; failed: string[] }> {
  const smtp = resolvedSmtp();
  if (!smtp.configured) return { sent: 0, failed: recipients };

  const config: SmtpConfig = {
    host: smtp.host, port: smtp.port, secure: smtp.secure, user: smtp.user, pass: smtp.pass,
  };
  const brand = brandName();
  // Sanitise once, then derive both parts from the cleaned markup: the text
  // alternative is built from the same string, so a link the HTML part dropped
  // cannot survive in the text part.
  const rich = opts.html ? sanitizeBroadcastHtml(body) : "";
  const html = opts.html
    ? layout(brand, "", rich, { heading: false })
    : layout(brand, subject, `<div>${escapeHtml(body).replace(/\n/g, "<br>")}</div>`);
  const text = opts.html ? htmlToText(rich) : body;

  let sent = 0;
  const failed: string[] = [];
  for (const to of recipients) {
    try {
      await sendMail(config, { from: smtp.from, to, subject, text, html });
      sent++;
    } catch (error: any) {
      console.warn(`[mail] Broadcast to ${to} failed: ${error.message}`);
      failed.push(to);
    }
  }
  return { sent, failed };
}

/**
 * Broadcasts are queued, not sent inline.
 *
 * A transactional relay has a daily allowance (Brevo's free tier is 300
 * messages; SendGrid and Resend are 100). A broadcast to more accounts than the
 * remainder used to run the loop through every address regardless: the relay
 * accepted the first N and then answered the rest with a quota error, and the
 * admin was left with a long failure list and nothing to resume.
 *
 * So a broadcast is now written to `broadcast_queue` as one row per recipient
 * and a drainer sends whatever today's allowance permits, continuing
 * automatically tomorrow. That also fixes the earlier proxy-timeout problem for
 * free: the request returns in milliseconds with a batch id, and the dashboard
 * polls the batch's counts.
 *
 * The drainer is a single in-process loop guarded by `draining`, so two timer
 * ticks or two dashboard saves cannot double-send. The queue rows are the
 * truth; the loop only decides how many of them to attempt now.
 */

/** Is the drainer running? One send loop at a time, per process. */
let draining = false;

export interface BroadcastProgress {
  batchId: string;
  subject: string;
  total: number;
  sent: number;
  failed: number;
  pending: number;
  /** True while there is still work waiting for this process to pick up. */
  queued: boolean;
  /** When the next pending message is due, when it waits on a quota reset. */
  nextAttemptAt: string | null;
}

/**
 * Queue a broadcast for delivery. Returns at once with the batch id.
 *
 * The bodies are rendered once, here, not per recipient: a template is several
 * kilobytes and a few thousand users would otherwise store it a few thousand
 * times.
 */
export function queueBroadcast(
  recipients: string[],
  subject: string,
  body: string,
  opts: { html?: boolean; createdBy?: string | null } = {}
): { batchId: string; total: number } {
  const brand = brandName();
  const rich = opts.html ? sanitizeBroadcastHtml(body) : "";
  const html = opts.html
    ? layout(brand, "", rich, { heading: false })
    : layout(brand, subject, `<div>${escapeHtml(body).replace(/\n/g, "<br>")}</div>`);
  const text = opts.html ? htmlToText(rich) : body;

  const batch = enqueueBroadcast({
    subject,
    html,
    text,
    recipients,
    createdBy: opts.createdBy ?? null,
  });

  // Kick the drainer without waiting for it: the HTTP route must return now,
  // and the drainer would otherwise run the whole send inside this call.
  void drainBroadcastQueue();

  return { batchId: batch.id, total: batch.total };
}

/**
 * How many messages are left in today's allowance.
 *
 * `emailDailyLimit` 0 means unlimited, which is right for a self-hosted relay;
 * the count is taken from rows already sent since local midnight, so it
 * survives a restart and needs no separate counter.
 */
export function broadcastAllowanceLeft(now = new Date()): number {
  const limit = getSettings().emailDailyLimit;
  if (!limit) return Infinity;
  return Math.max(0, limit - broadcastSentToday(now));
}

/** Local midnight tonight, as the moment the allowance resets. */
function nextAllowanceReset(now = new Date()): Date {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return next;
}

/**
 * Is this failure worth retrying?
 *
 * A 4xx SMTP reply is temporary — most often "quota exceeded" or "rate
 * limited" — and must wait for tomorrow's allowance. A 5xx reply (bad address,
 * blocked recipient, auth failure) would fail the same way forever. The SMTP
 * client surfaces the server's own code in the error text.
 */
function isRetryableSmtpError(error: string): boolean {
  const match = error.match(/\bSMTP (\d{3})\b/);
  return Boolean(match && match[1].startsWith("4"));
}

/**
 * Send one due message. Returns "sent", "retry" (left pending for later) or
 * "failed" (given up on).
 */
async function attemptQueuedRow(
  config: SmtpConfig,
  smtp: ReturnType<typeof resolvedSmtp>,
  batch: { subject: string; html: string; text: string },
  row: { id: number; email: string }
): Promise<"sent" | "retry" | "failed"> {
  try {
    await sendMail(config, {
      from: smtp.from,
      to: row.email,
      subject: batch.subject,
      text: batch.text,
      html: batch.html,
    });
    markBroadcastSent(row.id);
    return "sent";
  } catch (error: any) {
    const message = error?.message || String(error);
    if (isRetryableSmtpError(message)) {
      // Leave the row pending with a next-attempt time after midnight, so
      // tomorrow's allowance picks it up without the admin doing anything.
      markBroadcastFailed(row.id, message, nextAllowanceReset());
      return "retry";
    }
    markBroadcastFailed(row.id, message, null);
    return "failed";
  }
}

/**
 * Send whatever the allowance permits, then stop.
 *
 * One loop at a time. It reads the allowance at the top and again between
 * chunks, sends until it is spent, and leaves the rest pending — the nightly
 * timer (see `startBroadcastDrainer`) calls it again after midnight. A
 * retryable failure ends the run: if the relay is refusing because the quota is
 * gone, trying the other 200 recipients only burns requests against the same
 * limit.
 */
export async function drainBroadcastQueue(): Promise<{
  sent: number;
  failed: number;
  retried: number;
}> {
  if (draining) return { sent: 0, failed: 0, retried: 0 };
  const smtp = resolvedSmtp();
  if (!smtp.configured) return { sent: 0, failed: 0, retried: 0 };

  draining = true;
  const config: SmtpConfig = {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    user: smtp.user,
    pass: smtp.pass,
  };
  let sent = 0;
  let failed = 0;
  let retried = 0;
  try {
    const intervalMs = Math.max(0, getSettings().emailSendIntervalMs);
    // Pull in chunks so a huge batch is not read into memory in one go, and
    // re-check the allowance between chunks, not just once at the start.
    for (;;) {
      const left = broadcastAllowanceLeft();
      if (left <= 0) break;
      const rows = dueBroadcastRows(Math.min(left === Infinity ? 200 : left, 200));
      if (rows.length === 0) break;

      for (const row of rows) {
        if (broadcastAllowanceLeft() <= 0) break;
        const batch = getBroadcastBatch(row.batchId);
        if (!batch) {
          // The batch was deleted while rows were still queued; nothing to send.
          markBroadcastFailed(row.id, "Batch no longer exists.", null);
          failed++;
          continue;
        }
        const outcome = await attemptQueuedRow(config, smtp, batch, row);
        if (outcome === "sent") {
          sent++;
        } else if (outcome === "failed") {
          failed++;
        } else {
          retried++;
          break; // quota or another temporary refusal: stop, try later
        }
        if (intervalMs > 0) await new Promise((r) => setTimeout(r, intervalMs));
      }
      if (retried > 0) break;
    }
  } catch (error: any) {
    console.warn(`[mail] Broadcast drain failed: ${error.message}`);
  } finally {
    draining = false;
  }
  return { sent, failed, retried };
}

/** Is the drainer mid-run? The dashboard shows "sending…" while it is. */
export function isBroadcastDraining(): boolean {
  return draining;
}

export async function sendVerification(to: string, code: string, locale?: string | null): Promise<boolean> {
  const brand = brandName();
  const text = pick(
    locale,
    `Welcome to ${brand}!\n\n` +
      `Your verification code is: ${code}\n\n` +
      `Enter it on the sign-up page to activate your account. It expires in 15 minutes.\n\n` +
      `If you did not create an account, you can ignore this email.`,
    `欢迎使用 ${brand}！\n\n` +
      `你的验证码是：${code}\n\n` +
      `请在注册页面输入该验证码以激活账户。验证码 15 分钟后失效。\n\n` +
      `如果你没有注册账户，请忽略此邮件。`,
    `Chào mừng tới ${brand}!\n\n` +
      `Mã xác minh của bạn là: ${code}\n\n` +
      `Nhập mã này ở trang đăng ký để kích hoạt tài khoản. Mã hết hạn sau 15 phút.\n\n` +
      `Nếu bạn không tạo tài khoản, hãy bỏ qua email này.`
  );
  const html = layout(
    brand,
    pick(locale, "Confirm your email", "确认你的邮箱", "Xác nhận email của bạn"),
    pick(
      locale,
      `<p>Welcome to ${escapeHtml(brand)}! Enter this code to activate your account:</p>` +
        codeBlock(code) +
        `<p class="muted">It expires in 15 minutes. If you didn't sign up, ignore this email.</p>`,
      `<p>欢迎使用 ${escapeHtml(brand)}！请输入以下验证码以激活账户：</p>` +
        codeBlock(code) +
        `<p class="muted">验证码 15 分钟后失效。如果这不是你本人注册，请忽略此邮件。</p>`,
      `<p>Chào mừng tới ${escapeHtml(brand)}! Nhập mã này để kích hoạt tài khoản:</p>` +
        codeBlock(code) +
        `<p class="muted">Mã hết hạn sau 15 phút. Nếu bạn không đăng ký, hãy bỏ qua email này.</p>`
    )
  );
  return deliver(
    to,
    pick(locale, `${brand}: your verification code`, `${brand}：你的验证码`, `${brand}: mã xác minh của bạn`),
    text,
    html
  );
}

export async function sendPasswordReset(to: string, code: string, locale?: string | null): Promise<boolean> {
  const brand = brandName();
  const link = `${resolvedPublicUrl()}/#reset=${encodeURIComponent(code)}`;
  const text = pick(
    locale,
    `A password reset was requested for your ${brand} account.\n\n` +
      `Your reset code is: ${code}\n\n` +
      `Open this link to set a new password (or enter the code manually):\n${link}\n\n` +
      `The code expires in 30 minutes. If you did not request this, ignore this email — your password is unchanged.`,
    `你的 ${brand} 账户请求了重置密码。\n\n` +
      `你的重置验证码是：${code}\n\n` +
      `打开以下链接设置新密码（或手动输入验证码）：\n${link}\n\n` +
      `验证码 30 分钟后失效。如果这不是你本人操作，请忽略此邮件——你的密码不会改变。`,
    `Có yêu cầu đặt lại mật khẩu cho tài khoản ${brand} của bạn.\n\n` +
      `Mã đặt lại của bạn là: ${code}\n\n` +
      `Mở liên kết này để đặt mật khẩu mới (hoặc nhập mã thủ công):\n${link}\n\n` +
      `Mã hết hạn sau 30 phút. Nếu bạn không yêu cầu, hãy bỏ qua email này — mật khẩu của bạn không đổi.`
  );
  const html = layout(
    brand,
    pick(locale, "Reset your password", "重置你的密码", "Đặt lại mật khẩu"),
    pick(
      locale,
      `<p>A password reset was requested for your ${escapeHtml(brand)} account.</p>` +
        codeBlock(code) +
        `<p><a class="btn" href="${escapeHtml(link)}">Set a new password</a></p>` +
        `<p class="muted">The code expires in 30 minutes. If you didn't request this, ignore this email.</p>`,
      `<p>你的 ${escapeHtml(brand)} 账户请求了重置密码。</p>` +
        codeBlock(code) +
        `<p><a class="btn" href="${escapeHtml(link)}">设置新密码</a></p>` +
        `<p class="muted">验证码 30 分钟后失效。如果这不是你本人操作，请忽略此邮件。</p>`,
      `<p>Có yêu cầu đặt lại mật khẩu cho tài khoản ${escapeHtml(brand)} của bạn.</p>` +
        codeBlock(code) +
        `<p><a class="btn" href="${escapeHtml(link)}">Đặt mật khẩu mới</a></p>` +
        `<p class="muted">Mã hết hạn sau 30 phút. Nếu bạn không yêu cầu, hãy bỏ qua email này.</p>`
    )
  );
  return deliver(
    to,
    pick(locale, `${brand}: reset your password`, `${brand}：重置你的密码`, `${brand}: đặt lại mật khẩu`),
    text,
    html
  );
}

/** Tell the support inbox a user has asked for a top-up. */
export async function sendTopupRequestToAdmin(
  userEmail: string,
  amountUsd: number,
  message: string
): Promise<boolean> {
  const smtp = resolvedSmtp();
  const brand = brandName();
  const text =
    `${userEmail} requested a top-up of $${amountUsd.toFixed(2)}.\n\n` +
    (message ? `Message:\n${message}\n\n` : "") +
    `Approve or reject it from the Users tab of the ${brand} admin dashboard.`;
  const html = layout(
    brand,
    "New top-up request",
    `<p><b>${escapeHtml(userEmail)}</b> requested <b>$${amountUsd.toFixed(2)}</b>.</p>` +
      (message ? `<blockquote>${escapeHtml(message)}</blockquote>` : "") +
      `<p class="muted">Approve or reject it from the Users tab of the admin dashboard.</p>`
  );
  return deliver(smtp.support, `${brand}: top-up request from ${userEmail}`, text, html);
}

/** Tell a user their top-up was approved or rejected. */
export async function sendTopupResolved(
  to: string,
  approved: boolean,
  amountUsd: number,
  note: string,
  locale?: string | null
): Promise<boolean> {
  const brand = brandName();
  const verb = pick(
    locale,
    approved ? "approved" : "declined",
    approved ? "已批准" : "已拒绝",
    approved ? "đã được duyệt" : "đã bị từ chối"
  );
  const text = pick(
    locale,
    `Your top-up request of $${amountUsd.toFixed(2)} was ${verb}.\n` +
      (note ? `\nNote: ${note}\n` : "") +
      (approved ? `\nThe credit is now on your account.` : ""),
    `你的充值申请（$${amountUsd.toFixed(2)}）${verb}。\n` +
      (note ? `\n备注：${note}\n` : "") +
      (approved ? `\n额度已充入你的账户。` : ""),
    `Yêu cầu nạp tiền $${amountUsd.toFixed(2)} của bạn ${verb}.\n` +
      (note ? `\nGhi chú: ${note}\n` : "") +
      (approved ? `\nTín dụng đã được cộng vào tài khoản của bạn.` : "")
  );
  const html = layout(
    brand,
    pick(locale, `Top-up ${verb}`, `充值${verb}`, `Nạp tiền ${verb}`),
    pick(
      locale,
      `<p>Your top-up request of <b>$${amountUsd.toFixed(2)}</b> was <b>${verb}</b>.</p>` +
        (note ? `<blockquote>${escapeHtml(note)}</blockquote>` : "") +
        (approved ? `<p class="muted">The credit is now on your account.</p>` : ""),
      `<p>你的充值申请（<b>$${amountUsd.toFixed(2)}</b>）<b>${verb}</b>。</p>` +
        (note ? `<blockquote>${escapeHtml(note)}</blockquote>` : "") +
        (approved ? `<p class="muted">额度已充入你的账户。</p>` : ""),
      `<p>Yêu cầu nạp tiền <b>$${amountUsd.toFixed(2)}</b> của bạn <b>${verb}</b>.</p>` +
        (note ? `<blockquote>${escapeHtml(note)}</blockquote>` : "") +
        (approved ? `<p class="muted">Tín dụng đã được cộng vào tài khoản của bạn.</p>` : "")
    )
  );
  return deliver(
    to,
    pick(locale, `${brand}: top-up ${verb}`, `${brand}：充值${verb}`, `${brand}: nạp tiền ${verb}`),
    text,
    html
  );
}

/**
 * Tell a user their account was suspended by the anti-spam system.
 *
 * The Terms allow suspension without notice (§3), but telling the person is
 * fairer and gives them the chance to contest a false positive — which is the
 * whole point of an appeal address. Best-effort like every other send: a relay
 * outage must never fail the admin action that disabled the account.
 *
 * `contact` is the operator's support address (falls back to the SMTP From), so
 * a self-hosted install with a different support email is addressed correctly.
 */
export async function sendAccountDisabled(
  to: string,
  contact: string,
  locale?: string | null
): Promise<boolean> {
  const brand = brandName();
  const who = contact || resolvedSmtp().support;
  const text = pick(
    locale,
    `Our automated spam-protection system flagged your ${brand} account for activity that looks automated or abusive, so it has been temporarily suspended.\n\n` +
      `While suspended, your API keys cannot be used and you cannot sign in. No data has been deleted.\n\n` +
      `If you believe this is a mistake, reply to this email or contact us at ${who} and we will review it.`,
    `我们的自动反垃圾系统发现你的 ${brand} 账户存在疑似自动化或滥用行为,因此已暂时停用该账户。\n\n` +
      `停用期间,你的 API 密钥无法使用,也无法登录。数据未被删除。\n\n` +
      `如果你认为这是误判,请回复本邮件,或通过 ${who} 联系我们,我们会进行复核。`,
    `Hệ thống chống spam tự động của chúng tôi phát hiện tài khoản ${brand} của bạn có dấu hiệu hoạt động tự động hoặc lạm dụng, nên tài khoản đã tạm thời bị khóa.\n\n` +
      `Trong thời gian bị khóa, các API key của bạn không dùng được và bạn không thể đăng nhập. Dữ liệu chưa bị xóa.\n\n` +
      `Nếu bạn cho rằng đây là nhầm lẫn, hãy trả lời email này hoặc liên hệ với chúng tôi qua ${who} để được xem xét lại.`
  );
  const html = layout(
    brand,
    pick(locale, "Your account has been suspended", "你的账户已被停用", "Tài khoản của bạn đã bị khóa"),
    pick(
      locale,
      `<p>Our automated spam-protection system flagged your <b>${escapeHtml(brand)}</b> account for activity that looks automated or abusive, so it has been temporarily suspended.</p>` +
        `<p>While suspended, your API keys cannot be used and you cannot sign in. <b>No data has been deleted.</b></p>` +
        `<p>If you believe this is a mistake, email <a href="mailto:${escapeHtml(who)}">${escapeHtml(who)}</a> and we will review it.</p>`,
      `<p>我们的自动反垃圾系统发现你的 <b>${escapeHtml(brand)}</b> 账户存在疑似自动化或滥用行为,因此已暂时停用该账户。</p>` +
        `<p>停用期间,你的 API 密钥无法使用,也无法登录。<b>数据未被删除。</b></p>` +
        `<p>如果你认为这是误判,请发送邮件至 <a href="mailto:${escapeHtml(who)}">${escapeHtml(who)}</a>,我们会进行复核。</p>`,
      `<p>Hệ thống chống spam tự động của chúng tôi phát hiện tài khoản <b>${escapeHtml(brand)}</b> của bạn có dấu hiệu hoạt động tự động hoặc lạm dụng, nên tài khoản đã tạm thời bị khóa.</p>` +
        `<p>Trong thời gian bị khóa, các API key của bạn không dùng được và bạn không thể đăng nhập. <b>Dữ liệu chưa bị xóa.</b></p>` +
        `<p>Nếu bạn cho rằng đây là nhầm lẫn, hãy gửi email tới <a href="mailto:${escapeHtml(who)}">${escapeHtml(who)}</a> để được xem xét lại.</p>`
    )
  );
  return deliver(
    to,
    pick(locale, `${brand}: your account has been suspended`, `${brand}:你的账户已被停用`, `${brand}: tài khoản của bạn đã bị khóa`),
    text,
    html
  );
}

/** Warn a user their wallet has dropped below the threshold they set. */
export async function sendLowBalance(
  to: string,
  balanceUsd: number,
  thresholdUsd: number,
  locale?: string | null
): Promise<boolean> {
  const brand = brandName();
  const portal = `${resolvedPublicUrl()}/#wallet`;
  const text = pick(
    locale,
    `Your ${brand} credit balance is low: $${balanceUsd.toFixed(2)} (below your $${thresholdUsd.toFixed(2)} alert).\n\n` +
      `Top up to avoid interruptions to paid models:\n${portal}\n`,
    `你的 ${brand} 余额偏低：$${balanceUsd.toFixed(2)}（低于你设置的 $${thresholdUsd.toFixed(2)} 提醒阈值）。\n\n` +
      `请充值以免付费模型中断：\n${portal}\n`,
    `Số dư tín dụng ${brand} của bạn đang thấp: $${balanceUsd.toFixed(2)} (dưới ngưỡng cảnh báo $${thresholdUsd.toFixed(2)} của bạn).\n\n` +
      `Hãy nạp thêm để tránh gián đoạn các mô hình trả phí:\n${portal}\n`
  );
  const html = layout(
    brand,
    pick(locale, "Your credit is running low", "你的余额偏低", "Tín dụng của bạn sắp cạn"),
    pick(
      locale,
      `<p>Your balance is <b>$${balanceUsd.toFixed(2)}</b>, below the <b>$${thresholdUsd.toFixed(2)}</b> alert you set.</p>` +
        `<p><a class="btn" href="${escapeHtml(portal)}">Top up your wallet</a></p>` +
        `<p class="muted">You'll get this reminder once until you top up again.</p>`,
      `<p>你的余额为 <b>$${balanceUsd.toFixed(2)}</b>，低于你设置的 <b>$${thresholdUsd.toFixed(2)}</b> 提醒阈值。</p>` +
        `<p><a class="btn" href="${escapeHtml(portal)}">为钱包充值</a></p>` +
        `<p class="muted">在你再次充值之前，此提醒只会发送一次。</p>`,
      `<p>Số dư của bạn là <b>$${balanceUsd.toFixed(2)}</b>, dưới ngưỡng cảnh báo <b>$${thresholdUsd.toFixed(2)}</b> bạn đã đặt.</p>` +
        `<p><a class="btn" href="${escapeHtml(portal)}">Nạp tiền vào ví</a></p>` +
        `<p class="muted">Bạn sẽ nhận nhắc nhở này một lần cho tới khi nạp thêm.</p>`
    )
  );
  return deliver(
    to,
    pick(locale, `${brand}: low credit balance`, `${brand}：余额偏低`, `${brand}: số dư tín dụng thấp`),
    text,
    html
  );
}

// ── Templating ─────────────────────────────────────────────────────────────

function escapeHtml(s: string): string {
  return String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]!));
}

function codeBlock(code: string): string {
  return `<div style="font-family:ui-monospace,monospace;font-size:28px;font-weight:700;letter-spacing:6px;background:#0e1424;color:#35e0d8;border-radius:10px;padding:18px;text-align:center;margin:18px 0">${escapeHtml(code)}</div>`;
}

/**
 * One dark, self-contained HTML shell matching the portal's look.
 *
 * `opts.heading === false` drops the `<h1>` — an admin-composed rich body
 * carries its own title, and printing the subject above it would say it twice.
 */
function layout(
  brand: string,
  heading: string,
  body: string,
  opts: { heading?: boolean } = {}
): string {
  const showHeading = opts.heading !== false;
  return `<!doctype html><html><body style="margin:0;background:#0a0e1a;padding:32px 16px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
    <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;background:#131a2e;border:1px solid #26314f;border-radius:16px;overflow:hidden">
      <tr><td style="padding:28px 28px ${showHeading ? "8px" : "4px"}">
        <div style="font-weight:800;font-size:18px;color:#eaeefb">${escapeHtml(brand)}</div>
        ${showHeading ? `<h1 style="font-size:22px;color:#eaeefb;margin:18px 0 4px">${escapeHtml(heading)}</h1>` : ""}
      </td></tr>
      <tr><td style="padding:0 28px 28px;color:#9aa6c8;font-size:15px;line-height:1.6">
        <style>
          a.btn{display:inline-block;background:#35e0d8;color:#04201f;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:9px;margin:4px 0}
          .muted{color:#67739a;font-size:13px}
          blockquote{border-left:3px solid #26314f;margin:12px 0;padding:4px 14px;color:#9aa6c8}
          .email-title{font-size:22px;font-weight:700;color:#eaeefb;margin:0 0 6px;line-height:1.3}
          .email-lead{color:#9aa6c8;font-size:15px;margin:0 0 18px}
          .email-h{font-size:16px;font-weight:600;color:#eaeefb;margin:22px 0 8px}
          .email-p{margin:0 0 14px;color:#c3cbe4}
          .email-divider{border:0;border-top:1px solid #26314f;margin:22px 0}
          .email-btn{display:inline-block;background:#35e0d8;color:#04201f;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:9px;margin:6px 0}
          .email-btn.secondary{background:transparent;color:#35e0d8;border:1px solid #35e0d8}
          .email-callout{background:#0e1424;border:1px solid #26314f;border-radius:10px;padding:14px 16px;margin:16px 0;color:#c3cbe4;font-size:14px}
          .email-callout.accent{border-color:#35e0d8}
          .email-table{width:100%;border-collapse:collapse;margin:16px 0;font-size:14px}
          .email-table th,.email-table td{text-align:left;padding:9px 12px;border-bottom:1px solid #26314f;color:#c3cbe4}
          .email-table th{color:#eaeefb;font-weight:600;background:#0e1424}
          .email-code{font-family:ui-monospace,monospace;font-size:26px;font-weight:700;letter-spacing:6px;background:#0e1424;color:#35e0d8;border-radius:10px;padding:18px;text-align:center;margin:18px 0}
          .email-foot{color:#67739a;font-size:12.5px;margin-top:2px}
          .email-list{margin:0 0 14px;padding-left:20px;color:#c3cbe4}
          .email-list li{margin-bottom:6px}
        </style>
        ${body}
      </td></tr>
    </table>
    <div style="color:#67739a;font-size:12px;margin-top:16px">Sent by ${escapeHtml(brand)}</div>
  </td></tr></table>
</body></html>`;
}

/**
 * Strip active content out of an admin-composed rich body before it is mailed.
 *
 * The composer produces a fixed vocabulary of markup, but the value still
 * arrives over HTTP from a browser, so nothing here may be trusted: a session
 * token is a credential like any other, and a smuggled `<script>` or an
 * `onclick` would ride the relay's domain into every recipient's inbox and get
 * it blocklisted. This is deliberately a deny-list of dangerous constructs
 * rather than a full parser — a whitelist would need an HTML parser (no
 * dependency here) and would silently drop the very styling that makes these
 * templates worth using.
 *
 * Removed: script/style/iframe/object/embed/form/input/link/meta/base tags with
 * their contents, every `on*` handler attribute, and `javascript:`/`data:`
 * hrefs (data: is kept only for images, which the composer inlines).
 */
function sanitizeBroadcastHtml(html: string): string {
  return html
    // Whole dangerous elements, content included. Nested cases (a <script> with
    // a </script> inside a string) are rare in composed mail; the non-greedy
    // match is the right trade for a broadcast template.
    .replace(/<(script|style|iframe|object|embed|form|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, "")
    // Void-ish elements that carry no visible body but can load or submit.
    .replace(/<(script|link|meta|base|input|textarea|select|button|frame|frameset)\b[^>]*>/gi, "")
    // Inline event handlers (onclick=, onerror=, ...), quoted either way.
    .replace(/\son[a-z-]+\s*=\s*"[^"]*"/gi, "")
    .replace(/\son[a-z-]+\s*=\s*'[^']*'/gi, "")
    .replace(/\son[a-z-]+\s*=\s*[^\s>]+/gi, "")
    // A javascript: URL is script in an href/src; strip the attribute's value.
    .replace(/\s(href|src|xlink:href)\s*=\s*(?:"|')\s*javascript:[^"']*(?:"|')/gi, "")
    // data: is only acceptable for an inline image; anything else is a document.
    .replace(/\s(href|src|xlink:href)\s*=\s*(?:"|')\s*data:(?!image\/)[^"']*(?:"|')/gi, "");
}

/**
 * A plain-text alternative for a rich body — what a text-only client shows.
 *
 * mail sends both parts, and a text/plain part that is angles-and-tags soup is
 * both ugly and a strong spam signal. This is a small, dumb converter: block
 * tags become breaks, links keep their text (and their URL in parentheses when
 * it differs), everything else is unescaped and collapsed. It is not a
 * renderer and does not try to be.
 */
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|table|blockquote|hr)\s*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "• ")
    .replace(/<h[1-6]\b[^>]*>/gi, "\n")
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const text = label.replace(/<[^>]+>/g, "").trim();
      return text && text !== href ? `${text} (${href})` : href;
    })
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
