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
import { sendMail, type SmtpConfig } from "../net/smtp.js";
import { resolvedSmtp, resolvedPublicUrl, brandName } from "../settings.js";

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
 * The body is plain text the admin typed; it is escaped and rendered into the
 * same branded HTML shell as every other mail, with newlines kept. Sends are
 * sequential (one connection reused per address would be nicer, but keeping it
 * simple avoids a half-open relay), each wrapped so one bad address does not
 * abort the run. Returns per-recipient success so the admin sees who it reached.
 */
export async function sendBroadcast(
  recipients: string[],
  subject: string,
  body: string
): Promise<{ sent: number; failed: string[] }> {
  const smtp = resolvedSmtp();
  if (!smtp.configured) return { sent: 0, failed: recipients };

  const config: SmtpConfig = {
    host: smtp.host, port: smtp.port, secure: smtp.secure, user: smtp.user, pass: smtp.pass,
  };
  const brand = brandName();
  const html = layout(brand, subject, `<div>${escapeHtml(body).replace(/\n/g, "<br>")}</div>`);

  let sent = 0;
  const failed: string[] = [];
  for (const to of recipients) {
    try {
      await sendMail(config, { from: smtp.from, to, subject, text: body, html });
      sent++;
    } catch (error: any) {
      console.warn(`[mail] Broadcast to ${to} failed: ${error.message}`);
      failed.push(to);
    }
  }
  return { sent, failed };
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

/** One dark, self-contained HTML shell matching the portal's look. */
function layout(brand: string, heading: string, body: string): string {
  return `<!doctype html><html><body style="margin:0;background:#0a0e1a;padding:32px 16px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
    <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;background:#131a2e;border:1px solid #26314f;border-radius:16px;overflow:hidden">
      <tr><td style="padding:28px 28px 8px">
        <div style="font-weight:800;font-size:18px;color:#eaeefb">${escapeHtml(brand)}</div>
        <h1 style="font-size:22px;color:#eaeefb;margin:18px 0 4px">${escapeHtml(heading)}</h1>
      </td></tr>
      <tr><td style="padding:0 28px 28px;color:#9aa6c8;font-size:15px;line-height:1.6">
        <style>a.btn{display:inline-block;background:#35e0d8;color:#04201f;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:9px;margin:4px 0}.muted{color:#67739a;font-size:13px}blockquote{border-left:3px solid #26314f;margin:12px 0;padding:4px 14px;color:#9aa6c8}</style>
        ${body}
      </td></tr>
    </table>
    <div style="color:#67739a;font-size:12px;margin-top:16px">Sent by ${escapeHtml(brand)}</div>
  </td></tr></table>
</body></html>`;
}
