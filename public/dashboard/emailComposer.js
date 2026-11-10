/**
 * Rich HTML editor for the admin's "Email users" composer.
 *
 * The plain-text broadcast box could not carry a heading, a button, a table or
 * the tracking-pixel-free layouts every real announcement needs, so this turns
 * the message field into a small WYSIWYG/HTML editor with a toolbar and a set
 * of ready-made templates.
 *
 * Design notes:
 *
 *   - It edits *email* HTML, not page HTML. The mailer wraps the body in a dark
 *     card shell with a fixed vocabulary of classes (.email-btn, .email-callout,
 *     .email-table, ...) and inlines the critical styles in the templates
 *     themselves, because a template that only looks right when a client keeps
 *     the <style> block falls apart in Outlook.
 *   - Formatting is applied with document.execCommand. It is deprecated, but it
 *     is the only contenteditable editing API every browser here implements
 *     (Safari included), and the alternative — tracking ranges and rewriting the
 *     DOM by hand — is a large amount of code for the same result in a
 *     single-line admin tool.
 *   - Two modes share one value: the visual editor and a raw HTML textarea. The
 *     toggle exists because a template *is* HTML, and an admin who wants to
 *     paste markup should not have to fight a toolbar to do it. `getHtml()`
 *     always reads from whichever mode is live.
 *   - Toolbar buttons never take focus (mousedown is prevented), so the
 *     selection the command applies to is still the one the admin made.
 */
const EmailEditor = (() => {
  "use strict";

  /** Inline-styled components, so they survive a client that drops <style>. */
  const S = {
    btn: "display:inline-block;background:#35e0d8;color:#04201f;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:9px;margin:6px 0",
    btnAlt: "display:inline-block;background:transparent;color:#35e0d8;text-decoration:none;font-weight:600;padding:11px 20px;border:1px solid #35e0d8;border-radius:9px;margin:6px 0",
    title: "font-size:22px;font-weight:700;color:#eaeefb;margin:0 0 6px;line-height:1.3",
    lead: "color:#9aa6c8;font-size:15px;margin:0 0 18px",
    h: "font-size:16px;font-weight:600;color:#eaeefb;margin:22px 0 8px",
    p: "margin:0 0 14px;color:#c3cbe4",
    hr: "border:0;border-top:1px solid #26314f;margin:22px 0",
    callout: "background:#0e1424;border:1px solid #26314f;border-radius:10px;padding:14px 16px;margin:16px 0;color:#c3cbe4;font-size:14px",
    calloutAccent: "background:#0e1424;border:1px solid #35e0d8;border-radius:10px;padding:14px 16px;margin:16px 0;color:#c3cbe4;font-size:14px",
    table: "width:100%;border-collapse:collapse;margin:16px 0;font-size:14px",
    th: "text-align:left;padding:9px 12px;color:#eaeefb;font-weight:600;background:#0e1424;border-bottom:1px solid #26314f",
    td: "text-align:left;padding:9px 12px;color:#c3cbe4;border-bottom:1px solid #26314f",
    foot: "color:#67739a;font-size:12.5px;margin-top:2px",
  };

  /**
   * Starter templates. Every one is self-contained: it opens with a title and a
   * lead line, because the rich body replaces the shell's own <h1> and would
   * otherwise start mid-air with the brand logo alone.
   */
  const TEMPLATES = [
    {
      id: "blank",
      name: "Blank",
      subject: "",
      html: "",
    },
    {
      id: "announce",
      name: "Product announcement",
      subject: "Something new at {{brand}}",
      html:
        `<div style="${S.title}">Something new at {{brand}}</div>` +
        `<div style="${S.lead}">New models, faster routing, and one fewer thing to configure.</div>` +
        `<p style="${S.p}">We just shipped an update that makes {{brand}} a little more useful:</p>` +
        `<ul style="margin:0 0 14px;padding-left:20px;color:#c3cbe4">` +
          `<li style="margin-bottom:6px"><b>Faster routing</b> — requests pick a healthy upstream first, so fewer calls fall back.</li>` +
          `<li style="margin-bottom:6px"><b>New models</b> — more providers are available through the same endpoint.</li>` +
          `<li style="margin-bottom:6px"><b>Better logs</b> — every request now records its upstream and cost.</li>` +
        `</ul>` +
        `<p style="margin:20px 0"><a href="{{portal}}" style="${S.btn}">Open the portal</a></p>` +
        `<p style="${S.foot}">No action is required — your API keys and endpoints keep working unchanged.</p>`,
    },
    {
      id: "maintenance",
      name: "Scheduled maintenance",
      subject: "Scheduled maintenance on {{brand}}",
      html:
        `<div style="${S.title}">Scheduled maintenance</div>` +
        `<div style="${S.lead}">A short window when the API may briefly return errors.</div>` +
        `<table style="${S.table}">` +
          `<tr><th style="${S.th}">Starts</th><td style="${S.td}">Saturday, 02:00 UTC</td></tr>` +
          `<tr><th style="${S.th}">Ends</th><td style="${S.td}">Saturday, 04:00 UTC</td></tr>` +
          `<tr><th style="${S.th}">Impact</th><td style="${S.td}">Occasional 5xx responses; retries with backoff will ride it out.</td></tr>` +
        `</table>` +
        `<p style="${S.p}">We are upgrading storage and rolling out the routing changes from last month. Requests that cannot be served are retried automatically, so most clients will not notice.</p>` +
        `<div style="${S.callout}"><b>What you should do:</b> nothing, if your client already retries. If you post-process failures, plan for a few around the window.</div>` +
        `<p style="${S.foot}">Questions? Just reply to this email.</p>`,
    },
    {
      id: "promo",
      name: "Promotion / credit bonus",
      subject: "A little extra credit on {{brand}}",
      html:
        `<div style="${S.title}">A little extra credit</div>` +
        `<div style="${S.lead}">Top up this week and we will match part of it.</div>` +
        `<div style="${S.calloutAccent}">` +
          `<div style="font-size:28px;font-weight:800;color:#35e0d8;margin-bottom:4px">+20% bonus</div>` +
          `<div>On every wallet top-up until the end of the month.</div>` +
        `</div>` +
        `<p style="${S.p}">Credit is applied to your balance the moment a payment clears, and it never expires while your account is active. There is no code to enter.</p>` +
        `<p style="margin:20px 0"><a href="{{portal}}" style="${S.btn}">Top up your wallet</a></p>` +
        `<p style="${S.foot}">Bonus credit is applied automatically. One bonus per account during the campaign.</p>`,
    },
    {
      // The promo change notice, English. Most users are not Vietnamese speakers,
      // so this is the default one an admin reaches for; the Vietnamese copy sits
      // beside it for the local audience. One ended, three current — and it states
      // the survey limit plainly: a user who opens ten surveys and completes none
      // must have been told why before they spent the time, or the next email
      // they send is a complaint.
      id: "promo-change-en",
      name: "Promo change notice (English)",
      subject: "Your {{brand}} free tokens are changing",
      html:
        `<div style="${S.title}">A change to your free tokens</div>` +
        `<div style="${S.lead}">You still get free tokens every day — but how you earn them has changed.</div>` +

        `<div style="${S.callout}">` +
          `<div style="font-weight:600;color:#eaeefb;margin-bottom:4px">The old offer has ended</div>` +
          `<div>The <b>5,000,000 free tokens per day</b> promotion has ended. That allowance is no longer added to your account automatically.</div>` +
        `</div>` +

        `<h2 style="${S.h}">What is available now</h2>` +
        `<table style="${S.table}">` +
          `<tr><th style="${S.th}">1,000,000 free tokens every day</th><td style="${S.td}">Added to your daily allowance automatically. Nothing to do.</td></tr>` +
          `<tr><th style="${S.th}">100% bonus on every top-up</th><td style="${S.td}">Pay $1 and get $2 of credit. Applies to every top-up.</td></tr>` +
          `<tr><th style="${S.th}">Earn by completing surveys — up to 10,000,000 tokens a day</th><td style="${S.td}">Open the <b>Earn tokens</b> menu, complete a survey, and the tokens are credited automatically.</td></tr>` +
        `</table>` +

        `<h2 style="${S.h}">About surveys — please read</h2>` +
        `<p style="${S.p}">Not every account can complete every survey. Each survey targets <b>a specific audience</b> — age, gender, region, habits, or the products you already use.</p>` +
        `<p style="${S.p}">When you open a survey, you will be asked a few questions to check whether you fit that audience. If <b>your details do not match</b>, the survey ends and you <b>receive no tokens</b> for that task — even if you have already spent time answering.</p>` +
        `<div style="${S.callout}">` +
          `<div style="font-weight:600;color:#eaeefb;margin-bottom:6px">This is normal, not a fault</div>` +
          `<div>It is how every survey platform works. Try another one — new surveys for different audiences appear every day.</div>` +
        `</div>` +
        `<p style="${S.p}"><b>Tips:</b> start with short surveys (1–3 minutes) so a mismatch costs you little time, and keep your account details accurate to improve your chances of qualifying.</p>` +

        `<hr style="${S.hr}">` +
        `<p style="margin:0 0 14px"><a href="{{portal}}" style="${S.btn}">Open the rewards page</a></p>` +
        `<p style="${S.foot}">You are receiving this because you have a {{brand}} account. Questions? Just reply to this email.</p>`,
    },
    {
      // Vietnamese copy of the notice above (see the comment on that entry).
      id: "promo-change",
      name: "Thông báo thay đổi khuyến mãi",
      subject: "Khuyến mãi mới tại {{brand}}",
      html:
        `<div style="${S.title}">Khuyến mãi tại {{brand}} vừa thay đổi</div>` +
        `<div style="${S.lead}">Mỗi ngày vẫn có tokens miễn phí — nhưng cách nhận đã khác đi.</div>` +

        `<div style="${S.callout}">` +
          `<div style="font-weight:600;color:#eaeefb;margin-bottom:4px">Chương trình cũ đã kết thúc</div>` +
          `<div>Ưu đãi <b>5.000.000 tokens miễn phí mỗi ngày</b> đã kết thúc. Phần tokens này không còn được cộng tự động nữa.</div>` +
        `</div>` +

        `<h2 style="${S.h}">Khuyến mãi đang áp dụng</h2>` +
        `<table style="${S.table}">` +
          `<tr><th style="${S.th}">1.000.000 tokens miễn phí mỗi ngày</th><td style="${S.td}">Tự động cộng vào hạn mức ngày của bạn. Không cần làm gì.</td></tr>` +
          `<tr><th style="${S.th}">Cộng 100% khi nạp tiền</th><td style="${S.td}">Nạp $1 nhận $2 vào ví. Áp dụng cho mọi lần nạp.</td></tr>` +
          `<tr><th style="${S.th}">Làm khảo sát — tới 10.000.000 tokens/ngày</th><td style="${S.td}">Mở menu <b>Earn tokens</b>, hoàn thành khảo sát và nhận tokens miễn phí.</td></tr>` +
        `</table>` +

        `<h2 style="${S.h}">Về khảo sát — vui lòng đọc</h2>` +
        `<p style="${S.p}">Không phải tài khoản nào cũng hoàn thành được khảo sát. Mỗi bài khảo sát nhắm đến <b>một nhóm người dùng cụ thể</b> — độ tuổi, giới tính, nơi sống, thói quen, sản phẩm đang dùng.</p>` +
        `<p style="${S.p}">Khi bạn mở một khảo sát, hệ thống sẽ hỏi vài thông tin để xác định bạn có thuộc nhóm đó không. Nếu <b>thông tin của bạn không phù hợp</b>, khảo sát sẽ kết thúc và bạn <b>không nhận được tokens</b> cho bài đó — kể cả khi đã dành thời gian trả lời.</p>` +
        `<div style="${S.callout}">` +
          `<div style="font-weight:600;color:#eaeefb;margin-bottom:6px">Điều này là bình thường, không phải lỗi</div>` +
          `<div>Đây là cách hoạt động của mọi nền tảng khảo sát. Hãy thử bài khác — mỗi ngày đều có nhiều khảo sát mới với các nhóm người dùng khác nhau.</div>` +
        `</div>` +
        `<p style="${S.p}"><b>Mẹo:</b> ưu tiên khảo sát có thời lượng ngắn (1–3 phút) để tránh mất thời gian khi không phù hợp, và điền đúng thông tin cá nhân trong tài khoản để tăng khả năng được chọn.</p>` +

        `<hr style="${S.hr}">` +
        `<p style="margin:0 0 14px"><a href="{{portal}}" style="${S.btn}">Mở trang khuyến mãi</a></p>` +
        `<p style="${S.foot}">Bạn nhận được email này vì có tài khoản tại {{brand}}. Nếu có thắc mắc, hãy trả lời email này.</p>`,
    },
    {
      id: "newsletter",
      name: "Monthly digest",
      subject: "What changed at {{brand}} this month",
      html:
        `<div style="${S.title}">What changed this month</div>` +
        `<div style="${S.lead}">A short round-up of releases, fixes and model additions.</div>` +
        `<h2 style="${S.h}">Shipped</h2>` +
        `<ul style="margin:0 0 14px;padding-left:20px;color:#c3cbe4">` +
          `<li style="margin-bottom:6px">Per-combo request and token ceilings.</li>` +
          `<li style="margin-bottom:6px">Client IP capture, and proxy-aware attribution.</li>` +
          `<li style="margin-bottom:6px">Streamed responses that survive an upstream that goes quiet.</li>` +
        `</ul>` +
        `<h2 style="${S.h}">New models</h2>` +
        `<p style="${S.p}">Several new models are reachable through the same endpoint — browse the model list in the portal to see what your keys can use.</p>` +
        `<h2 style="${S.h}">Coming up</h2>` +
        `<p style="${S.p}">Better usage exports, and dashboard charts that break spend down by model.</p>` +
        `<hr style="${S.hr}">` +
        `<p style="margin:0 0 14px"><a href="{{portal}}" style="${S.btnAlt}">Open the dashboard</a></p>` +
        `<p style="${S.foot}">You are receiving this because you have a {{brand}} account.</p>`,
    },
    {
      id: "welcome",
      name: "Welcome / onboarding",
      subject: "Welcome to {{brand}}",
      html:
        `<div style="${S.title}">Welcome aboard</div>` +
        `<div style="${S.lead}">Three steps to your first request.</div>` +
        `<p style="${S.p}"><b>1. Create a key.</b> Keys are per-project, so you can revoke one without touching the rest.</p>` +
        `<p style="${S.p}"><b>2. Point your client at the base URL.</b> Anything that speaks the OpenAI or Anthropic API works unchanged — only the base URL and key differ.</p>` +
        `<div style="${S.callout}"><div style="font-weight:600;color:#eaeefb;margin-bottom:6px">Base URL</div>` +
          `<code style="font-family:ui-monospace,monospace;color:#35e0d8;font-size:13px">{{baseUrl}}</code></div>` +
        `<p style="${S.p}"><b>3. Ask for something.</b> Start with the model list, pick a model your key can use, and send a normal chat request.</p>` +
        `<p style="margin:20px 0"><a href="{{portal}}" style="${S.btn}">Create your first key</a></p>` +
        `<p style="${S.foot}">Stuck? Reply to this email and a human will answer.</p>`,
    },
    {
      id: "survey",
      name: "Feedback request",
      subject: "Quick question about {{brand}}",
      html:
        `<div style="${S.title}">One quick question</div>` +
        `<div style="${S.lead}">It takes under a minute, and it shapes what we build next.</div>` +
        `<p style="${S.p}">What is the one thing that would make {{brand}} more useful to you? A missing model, a rough edge in the dashboard, a feature you keep hacking around — anything goes.</p>` +
        `<p style="margin:20px 0"><a href="{{portal}}" style="${S.btn}">Share your feedback</a></p>` +
        `<p style="${S.foot}">Replying to this email also reaches us directly.</p>`,
    },
    {
      id: "billing",
      name: "Billing notice",
      subject: "Your {{brand}} balance is running low",
      html:
        `<div style="${S.title}">Your balance is running low</div>` +
        `<div style="${S.lead}">Requests will start failing when it reaches zero.</div>` +
        `<div style="${S.callout}">` +
          `<table style="width:100%;border-collapse:collapse;font-size:14px">` +
            `<tr><td style="padding:4px 0;color:#9aa6c8">Current balance</td><td style="padding:4px 0;text-align:right;color:#eaeefb;font-weight:600">$0.00</td></tr>` +
            `<tr><td style="padding:4px 0;color:#9aa6c8">Estimated runway</td><td style="padding:4px 0;text-align:right;color:#eaeefb;font-weight:600">a few days</td></tr>` +
          `</table>` +
        `</div>` +
        `<p style="${S.p}">Top up to keep your keys working. Credit is added as soon as the payment clears, and unused credit stays on your account.</p>` +
        `<p style="margin:20px 0"><a href="{{portal}}" style="${S.btn}">Add credit</a></p>` +
        `<p style="${S.foot}">If you have already topped up, ignore this message.</p>`,
    },
  ];

  /** Turn the placeholders a template uses into real values. */
  function fillTemplate(html, vars) {
    return String(html).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : m
    );
  }

  function normaliseUrl(url) {
    const value = String(url || "").trim();
    if (!value) return "";
    if (/^(https?:|mailto:|tel:)/i.test(value)) return value;
    return `https://${value}`;
  }

  // ── Toolbar definition ───────────────────────────────────────────────────

  /**
   * Each item is either a button that runs a command, a select for block
   * format, or a separator. `state` names the execCommand state query that
   * lights the button up (queryCommandState), so the toolbar reflects the
   * caret's position.
   */
  const ICONS = {
    bold: "<b>B</b>",
    italic: "<i>I</i>",
    underline: "<u>U</u>",
    strike: "<s>S</s>",
    ul: "• List",
    ol: "1. List",
    quote: "❝",
    hr: "—",
    link: "🔗",
    code: "&lt;/&gt;",
    unformat: "Tx",
    undo: "↶",
    redo: "↷",
    left: "⬅",
    center: "↔",
    right: "➡",
    html: "HTML",
    preview: "Preview",
  };

  // ── Mount ────────────────────────────────────────────────────────────────

  /**
   * @param host  element to render into
   * @param opts  { value, placeholder, vars, onTemplate }
   * @returns {{ getHtml, getText, setHtml, focus, isEmpty }}
   */
  function mount(host, opts = {}) {
    host.classList.add("email-composer");
    host.innerHTML = "";

    const vars = {
      brand: opts.brand || "lbrouter",
      portal: opts.portal || "",
      baseUrl: opts.baseUrl || "",
      ...(opts.vars || {}),
    };

    // ── Toolbar ──
    const toolbar = document.createElement("div");
    toolbar.className = "ec-toolbar";
    host.appendChild(toolbar);

    const templateSelect = document.createElement("select");
    templateSelect.className = "ec-template";
    templateSelect.title = "Start from a template";
    templateSelect.setAttribute("aria-label", "Start from a template");
    const ph = document.createElement("option");
    ph.value = "";
    ph.textContent = "Templates…";
    templateSelect.appendChild(ph);
    TEMPLATES.forEach((t) => {
      const option = document.createElement("option");
      option.value = t.id;
      option.textContent = t.name;
      templateSelect.appendChild(option);
    });
    toolbar.appendChild(templateSelect);

    const sep = () => {
      const el = document.createElement("span");
      el.className = "ec-sep";
      return el;
    };

    const formatSelect = document.createElement("select");
    formatSelect.className = "ec-format";
    formatSelect.title = "Paragraph style";
    formatSelect.setAttribute("aria-label", "Paragraph style");
    [
      ["p", "Paragraph"],
      ["h1", "Title"],
      ["h2", "Heading"],
      ["h3", "Subheading"],
    ].forEach(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      formatSelect.appendChild(option);
    });
    toolbar.appendChild(formatSelect);

    const buttons = [];
    const button = (opts2) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ec-btn";
      btn.innerHTML = opts2.icon;
      btn.title = opts2.title;
      btn.setAttribute("aria-label", opts2.title);
      if (opts2.state) btn.dataset.state = opts2.state;
      // Keep the caret where it is when the button is pressed.
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => opts2.run(btn));
      toolbar.appendChild(btn);
      buttons.push(btn);
      return btn;
    };

    const exec = (cmd, value) => {
      // A <select> steals focus from a contenteditable, and with it the caret
      // (the toolbar buttons dodge this by preventing mousedown; a native select
      // cannot). Put the last in-editor selection back before applying.
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) restoreSelection();
      editor.focus();
      document.execCommand("styleWithCSS", false, "false");
      document.execCommand(cmd, false, value === undefined ? null : value);
      syncState();
      emitChange();
    };

    // ── Editing surface ──
    const editor = document.createElement("div");
    editor.className = "ec-surface";
    editor.contentEditable = "true";
    editor.setAttribute("role", "textbox");
    editor.setAttribute("aria-multiline", "true");
    if (opts.placeholder) editor.setAttribute("data-placeholder", opts.placeholder);

    const source = document.createElement("textarea");
    source.className = "ec-source";
    source.spellcheck = false;
    source.hidden = true;
    source.setAttribute("aria-label", "HTML source");

    const preview = document.createElement("div");
    preview.className = "ec-preview";
    preview.hidden = true;

    host.append(editor, source, preview);

    let mode = "visual"; // visual | source | preview

    // ── Save / restore the selection so popovers can apply a command ──
    let savedRange = null;
    const saveSelection = () => {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const anchor = sel.anchorNode;
      // `editor.contains(editor)` is true, so a range whose anchor *is* the
      // editor is the "caret parked at the root" the browser reports once focus
      // moves into a popover's input. Saving that would clobber the real range
      // the admin selected, and the link would land at the start of the body.
      if (!anchor || anchor === editor || !editor.contains(anchor)) return;
      savedRange = sel.getRangeAt(0).cloneRange();
    };
    /**
     * Focus the editor without disturbing the range we are about to apply.
     *
     * `preventScroll` is not cosmetic here: a plain `focus()` scrolls the
     * editor's ancestors, and a contenteditable that has just received focus
     * reports a collapsed caret at the root — firing selectionchange, whose
     * handler would overwrite `savedRange` with that empty range. Restoring the
     * saved range immediately after still races the observer in some browsers,
     * so the handler also ignores saves while a popover is open.
     */
    const focusEditor = () => {
      try { editor.focus({ preventScroll: true }); } catch { editor.focus(); }
    };
    const restoreSelection = () => {
      const range = savedRange;
      if (!range) return;
      focusEditor();
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    };
    document.addEventListener("selectionchange", () => {
      if (mode === "visual" && !popoverEl) saveSelection();
    });

    // ── Toolbar wiring ──
    button({ icon: ICONS.undo, title: "Undo", run: () => exec("undo") });
    button({ icon: ICONS.redo, title: "Redo", run: () => exec("redo") });
    toolbar.appendChild(sep());
    formatSelect.addEventListener("change", () => {
      exec("formatBlock", `<${formatSelect.value}>`);
    });

    button({ icon: ICONS.bold, title: "Bold", state: "bold", run: () => exec("bold") });
    button({ icon: ICONS.italic, title: "Italic", state: "italic", run: () => exec("italic") });
    button({ icon: ICONS.underline, title: "Underline", state: "underline", run: () => exec("underline") });
    button({ icon: ICONS.strike, title: "Strikethrough", state: "strikeThrough", run: () => exec("strikeThrough") });
    toolbar.appendChild(sep());
    button({ icon: ICONS.ul, title: "Bulleted list", state: "insertUnorderedList", run: () => exec("insertUnorderedList") });
    button({ icon: ICONS.ol, title: "Numbered list", state: "insertOrderedList", run: () => exec("insertOrderedList") });
    button({
      icon: ICONS.quote,
      title: "Quote",
      run: () => exec("formatBlock", "<blockquote>"),
    });
    button({
      icon: ICONS.code,
      title: "Monospace / code",
      run: () => {
        // A code block is a <pre>; a run of selected text that already lives in
        // one would nest, so unwrap first.
        const withinPre = closestTag("PRE");
        if (withinPre) exec("formatBlock", "<p>");
        else exec("formatBlock", "<pre>");
      },
    });
    button({ icon: ICONS.hr, title: "Divider", run: () => exec("insertHorizontalRule") });
    toolbar.appendChild(sep());
    button({ icon: ICONS.left, title: "Align left", run: () => exec("justifyLeft") });
    button({ icon: ICONS.center, title: "Align centre", run: () => exec("justifyCenter") });
    button({ icon: ICONS.right, title: "Align right", run: () => exec("justifyRight") });
    toolbar.appendChild(sep());
    button({ icon: ICONS.link, title: "Insert link", run: () => openLinkPopover() });
    button({ icon: ICONS.unformat, title: "Clear formatting", run: () => exec("removeFormat") });

    const spacer = document.createElement("span");
    spacer.className = "ec-grow";
    toolbar.appendChild(spacer);

    const htmlBtn = button({
      icon: ICONS.html,
      title: "Edit the raw HTML",
      run: () => toggleMode("source"),
    });
    const previewBtn = button({
      icon: ICONS.preview,
      title: "Preview the email",
      run: () => toggleMode("preview"),
    });

    /** The tag nearest the caret (or wrapping the selection). */
    function closestTag(tagName) {
      const sel = window.getSelection();
      let node = sel && sel.anchorNode;
      while (node && node !== editor) {
        if (node.nodeType === 1 && node.tagName === tagName) return node;
        node = node.parentNode;
      }
      return null;
    }

    // ── Link popover ──
    let popoverEl = null;
    function closePopover() {
      if (popoverEl) {
        popoverEl.remove();
        popoverEl = null;
      }
    }

    function openPopover({ label, placeholder, multiline, apply }) {
      // Save first, while the handler is still suppressed, then close. Closing
      // first re-arms the selectionchange handler, and the caret the browser
      // parks at the editor root when the popover took focus would be saved over
      // the real selection — the link then lands at the end of the block.
      saveSelection();
      closePopover();

      popoverEl = document.createElement("div");
      popoverEl.className = "ec-popover";

      const lab = document.createElement("label");
      lab.textContent = label;
      popoverEl.appendChild(lab);

      const input = document.createElement(multiline ? "textarea" : "input");
      if (multiline) input.rows = 5;
      else input.type = "text";
      input.placeholder = placeholder || "";
      input.className = "ec-popover-input";
      popoverEl.appendChild(input);

      const row = document.createElement("div");
      row.className = "ec-popover-actions";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "btn btn-ghost btn-sm";
      cancel.textContent = "Cancel";
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "btn btn-primary btn-sm";
      ok.textContent = "Apply";
      row.append(cancel, ok);

      popoverEl.appendChild(row);
      host.appendChild(popoverEl);

      const submit = () => {
        const value = input.value.trim();
        closePopover();
        if (value) apply(value);
      };
      cancel.addEventListener("click", () => {
        closePopover();
        editor.focus();
      });
      ok.addEventListener("click", submit);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          submit();
        } else if (e.key === "Escape") {
          closePopover();
          editor.focus();
        }
      });
      setTimeout(() => input.focus(), 30);
    }

    function openLinkPopover() {
      const existing = closestTag("A");
      openPopover({
        label: "Link address",
        placeholder: "https://example.com",
        apply: (raw) => {
          const url = normaliseUrl(raw);

          // Editing an existing link: just repoint it.
          if (existing) {
            existing.setAttribute("href", url);
            editor.focus();
            emitChange();
            return;
          }

          // Apply to the saved range directly. Focusing the editor first and
          // reading its selection races the browser, which may collapse the
          // caret to the root when focus lands; the clone we already hold is the
          // authoritative one.
          const range = savedRange;
          if (range) {
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          }

          /**
           * Wrap the selection by hand rather than with execCommand("createLink").
           * The command's result varies by browser — Firefox wraps the block
           * element and duplicates the text when the range spans one — and the
           * popover is the one place the selection has just been restored from a
           * clone, exactly the case those quirks surface in. A range we own is
           * deterministic: extract the selected nodes into the anchor, or insert a
           * bare anchor at the caret when nothing is selected.
           */
          if (range && !range.collapsed) {
            wrapRangeAt(editor, range, url);
          } else if (range) {
            range.insertNode(makeLink(url));
          }

          focusEditor();
          syncState();
          emitChange();
        },
      });
    }

    /**
     * Wrap `range`'s selected text in a link — built by hand, not by Range
     * mutation.
     *
     * Chromium's `extractContents`/`deleteContents` merge the head and tail of a
     * partially-selected text node. Selecting "beta" out of "Alpha beta gamma"
     * leaves one node reading "Alpha  gamma", so the surviving text is no longer
     * a clean prefix and the anchor has no position it can sit in. The fix is to
     * avoid the mutating path entirely: clone the selected nodes for the anchor,
     * then rewrite the boundary nodes ourselves using the offsets read from the
     * live range *before* anything is removed. That is exactly a manual split and
     * is deterministic across browsers.
     *
     * Covers the common case — a selection within one text node. A selection that
     * spans elements falls back to `execCommand("createLink")`, whose imperfect
     * result is still better than a mangled paragraph.
     */
    function wrapRangeAt(root, range, url) {
      const startNode = range.startContainer;
      const endNode = range.endContainer;
      const startOffset = range.startOffset;
      const endOffset = range.endOffset;

      const anchor = document.createElement("a");
      anchor.setAttribute("href", url);
      anchor.setAttribute("style", "color:#35e0d8");

      if (startNode === endNode && startNode.nodeType === 3) {
        const value = startNode.nodeValue || "";
        const selected = value.slice(startOffset, endOffset);
        if (selected) {
          // Keep a non-empty head and tail; an empty one is simply dropped,
          // which is what the browser would produce for a flush selection.
          const head = value.slice(0, startOffset);
          const tail = value.slice(endOffset);
          anchor.textContent = selected;
          const parent = startNode.parentNode;
          if (!parent) {
            root.appendChild(anchor);
            return;
          }
          /**
           * Rebuild rather than edit in place. Assigning `nodeValue` (or
           * `textContent`) on a node that is live in a contenteditable in this
           * engine is accepted but does not stick — the old text reappears,
           * duplicated after the new nodes. Detach the node, then insert the
           * head / anchor / tail as fresh nodes in its place: nothing already in
           * the tree is mutated.
           */
          const next = startNode.nextSibling;
          parent.removeChild(startNode);
          if (head) parent.insertBefore(document.createTextNode(head), next);
          parent.insertBefore(anchor, next);
          if (tail) parent.insertBefore(document.createTextNode(tail), next);
          return;
        }
      }

      // Selection spans nodes: let the browser do its best, then restore a
      // usable caret so the toolbar keeps working.
      try {
        document.execCommand("createLink", false, url);
      } catch {
        range.collapse(false);
        range.insertNode(makeLink(url));
      }
    }

    function makeLink(url) {
      const anchor = document.createElement("a");
      anchor.setAttribute("href", url);
      anchor.setAttribute("style", "color:#35e0d8");
      anchor.textContent = url;
      return anchor;
    }

    // ── Templates ──
    // Let the select retire its own focus after a pick, so the next keyboard
    // command reaches the editor rather than the dropdown.
    templateSelect.addEventListener("change", () => setTimeout(() => templateSelect.blur(), 0));

    templateSelect.addEventListener("change", async () => {
      const id = templateSelect.value;
      templateSelect.value = "";
      if (!id) return;
      const tpl = TEMPLATES.find((t) => t.id === id);
      if (!tpl) return;

      if (!isEmpty() && tpl.id !== "blank") {
        const ok = await Modal.confirm(
          "Replace the message?",
          `Loading “${tpl.name}” replaces what you have written.`,
          { confirmLabel: "Replace", danger: true }
        );
        if (!ok) return;
      }

      setHtml(fillTemplate(tpl.html, vars));
      if (opts.onTemplate) opts.onTemplate(tpl, fillTemplate(tpl.subject || "", vars));
      emitChange();
    });

    // ── Mode switching ──
    function toggleMode(next) {
      if (next === "preview" && mode === "preview") next = "visual";
      else if (next === "source" && mode === "source") next = "visual";

      if (mode === "visual" && next !== "visual") {
        source.value = editor.innerHTML;
      }
      if (mode === "source" && next !== "source") {
        // Replace contents rather than assigning innerHTML on the live editor —
        // the same identity quirk that breaks Range insertion on a mutation
        // applies here, and the popover/applier depends on the element staying
        // alive.
        editor.replaceChildren();
        editor.insertAdjacentHTML("afterbegin", source.value);
      }

      mode = next;
      editor.hidden = next !== "visual";
      source.hidden = next !== "source";
      preview.hidden = next !== "preview";
      htmlBtn.classList.toggle("active", next === "source");
      previewBtn.classList.toggle("active", next === "preview");

      if (next === "preview") renderPreview();
      if (next === "visual") setTimeout(() => editor.focus(), 20);
      if (next === "source") setTimeout(() => source.focus(), 20);
    }

    function renderPreview() {
      const html = getHtml();
      const brand = escapeHtml(vars.brand);
      preview.innerHTML =
        `<div class="ec-preview-note">Approximate rendering — the real email uses the same shell, other clients may differ.</div>` +
        `<div class="ec-preview-shell">` +
          `<div class="ec-preview-brand">${brand}</div>` +
          `<div class="ec-preview-body"></div>` +
        `</div>` +
        `<div class="ec-preview-foot">Sent by ${brand}</div>`;
      // Clean into a detached document first, then adopt: inserting the raw
      // string and deleting `<script>`/handlers afterwards runs the risk that a
      // `<img onerror>` fires during the parse. Server-side sanitising is the
      // real guard (mailer.ts); this is the same deny-list applied before the
      // markup ever reaches the live document.
      const bodyEl = preview.querySelector(".ec-preview-body");
      if (!html) {
        bodyEl.innerHTML = `<p class="muted">Nothing to preview yet.</p>`;
        return;
      }
      const clean = new DOMParser().parseFromString(html, "text/html");
      clean.querySelectorAll("script,style,iframe,object,embed,link,meta").forEach((el) => el.remove());
      clean.body.querySelectorAll("*").forEach((el) => {
        [...el.attributes].forEach((attr) => {
          if (/^on/i.test(attr.name) || /^(href|src)$/i.test(attr.name) && /^\s*javascript:/i.test(attr.value)) {
            el.removeAttribute(attr.name);
          }
        });
      });
      bodyEl.innerHTML = clean.body.innerHTML;
    }

    // ── Value access ──
    function currentHtml() {
      return mode === "source" ? source.value : editor.innerHTML;
    }

    function isEmpty() {
      if (mode === "source") return !source.value.replace(/<[^>]*>/g, "").trim() && !/<(img|hr|table)\b/i.test(source.value);
      const text = (editor.textContent || "").replace(/​/g, "").trim();
      return !text && !editor.querySelector("img, hr, table");
    }

    /** Empty markup (`<p><br></p>`) is not a message; report it as "". */
    function getHtml() {
      return isEmpty() ? "" : currentHtml().trim();
    }

    function getText() {
      return (mode === "source" ? source.value : editor.innerText) || "";
    }

    function setHtml(html) {
      // Replacing contents rather than assigning `innerHTML` on the editor keeps
      // the element (and the selectionchange listener bound to it) alive.
      editor.replaceChildren();
      if (html) editor.insertAdjacentHTML("afterbegin", html);
      source.value = html || "";
      savedRange = null;
      // A template loaded while the preview is up must be visible; drop back to
      // the editor so the admin sees what they picked and can edit it.
      if (mode !== "visual") toggleMode("visual");
      emitChange();
    }

    function focus() {
      if (mode === "visual") editor.focus();
      else if (mode === "source") source.focus();
    }

    // ── Change + state ──
    const changeListeners = [];
    function emitChange() {
      changeListeners.forEach((fn) => fn(getHtml()));
    }

    function syncState() {
      buttons.forEach((btn) => {
        if (!btn.dataset.state) return;
        let on = false;
        try {
          on = document.queryCommandState(btn.dataset.state);
        } catch {
          on = false;
        }
        btn.classList.toggle("active", !!on);
      });
      try {
        const block = (document.queryCommandValue("formatBlock") || "").toLowerCase();
        if (["h1", "h2", "h3"].includes(block)) formatSelect.value = block;
        else formatSelect.value = "p";
      } catch {
        /* queryCommandValue is not implemented everywhere */
      }
    }

    editor.addEventListener("input", emitChange);
    editor.addEventListener("blur", () => {
      // Leaving a block that has become empty (e.g. the last paragraph after a
      // delete) would otherwise show the placeholder on a line below the
      // content. A lone empty block collapsing to nothing keeps it tidy.
      if (!editor.children.length || (editor.children.length === 1 && !editor.textContent.trim() && !editor.querySelector("img,hr,table"))) {
        editor.innerHTML = "";
      }
    });
    editor.addEventListener("keyup", syncState);
    editor.addEventListener("mouseup", syncState);
    source.addEventListener("input", emitChange);
    // Pasting from a web page drags in fonts, colours and <div> soup. Take the
    // plain text instead and let the author re-apply formatting.
    editor.addEventListener("paste", (e) => {
      const html = e.clipboardData && e.clipboardData.getData("text/html");
      e.preventDefault();
      const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
      if (html && /\S/.test(text)) {
        // Keep the *structure* of a paste from another editor: paragraphs and
        // lists survive, inline styling does not.
        document.execCommand("insertHTML", false, tidyPastedHtml(html));
      } else {
        document.execCommand("insertText", false, text);
      }
      emitChange();
    });

    setHtml(opts.value || "");
    if (isEmpty()) syncState();

    return {
      getHtml,
      getText,
      setHtml,
      focus,
      isEmpty,
      onChange: (fn) => changeListeners.push(fn),
      templates: TEMPLATES,
    };
  }

  // ── Small helpers ────────────────────────────────────────────────────────

  function escapeHtml(text) {
    return String(text ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch]));
  }
  function escapeAttr(text) {
    return escapeHtml(text);
  }

  /**
   * Reduce pasted HTML to the structural few the composer understands.
   * Headings, paragraphs, lists, bold/italic and links are kept — the shapes an
   * author actually pastes — and everything else collapses to text.
   */
  function tidyPastedHtml(html) {
    const doc = new window.DOMParser().parseFromString(html, "text/html");
    const allowed = new Set([
      "P", "BR", "B", "STRONG", "I", "EM", "U", "S", "UL", "OL", "LI",
      "H1", "H2", "H3", "H4", "BLOCKQUOTE", "A", "CODE", "PRE", "HR",
    ]);

    const clean = (node, out) => {
      node.childNodes.forEach((child) => {
        if (child.nodeType === 3) {
          out.appendChild(document.createTextNode(child.nodeValue));
          return;
        }
        if (child.nodeType !== 1) return;
        const tag = child.tagName;
        if (tag === "SCRIPT" || tag === "STYLE") return;
        if (!allowed.has(tag)) {
          clean(child, out);
          return;
        }
        const el = document.createElement(tag.toLowerCase());
        if (tag === "A") {
          const href = child.getAttribute("href") || "";
          if (/^(https?:|mailto:)/i.test(href)) el.setAttribute("href", href);
        }
        clean(child, el);
        out.appendChild(el);
      });
    };

    const holder = document.createElement("div");
    clean(doc.body, holder);
    return holder.innerHTML;
  }

  return { mount, TEMPLATES, fillTemplate };
})();
