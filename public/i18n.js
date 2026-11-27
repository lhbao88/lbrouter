/*
 * Shared UI translation for the portal and the admin dashboard.
 *
 * The source of truth for every screen stays English, written inline in the HTML
 * and the two app.js files. This file turns those English strings into another
 * language at runtime, so a string is authored once and translated in one place.
 *
 * How it works, and why this shape:
 *
 *   - A MutationObserver watches the document. Every element the apps render —
 *     including everything built later through innerHTML or textContent — passes
 *     through it, so nothing has to call a translate() by hand at each render
 *     site. Coverage cannot drift behind a new screen.
 *   - A text node keeps its English original the first time it is seen (`__i18nSrc`)
 *     and every language change re-derives from that original, never from the
 *     already-translated string. Switching zh → en therefore restores exactly.
 *   - Translating is idempotent: it only writes when the target differs, so the
 *     observer's own writes settle after one extra pass instead of looping.
 *
 * Strings with data in them ("3 failed", "~28 days") are matched by PATTERNS after
 * the exact-string dictionary, so the fixed words translate and the number rides
 * along.
 *
 * Enabled languages: English (the source), Simplified Chinese, and Vietnamese.
 * Each non-English language is one dictionary object (STRINGS_<lang> plus its
 * PATTERNS_<lang>); translateCore() picks the one matching the active language.
 * Adding another is one more pair of those tables and an entry in LANGS.
 */
(function () {
  "use strict";

  var LANG_KEY = "brouter_lang";
  var LANGS = ["en", "zh", "vi"];
  /**
   * Toggle labels cycle en → zh → vi → en. Each shows the name of the language
   * it switches *to*, written in that language's own script, so it is always
   * legible to whoever is looking at it.
   */
  var CYCLE_NEXT = { en: "zh", zh: "vi", vi: "en" };
  var LANG_NAME = { en: "EN", zh: "中文", vi: "Tiếng Việt" };
  var LANG_TITLE = {
    en: "Switch language",
    zh: "切换语言",
    vi: "Đổi ngôn ngữ",
  };
  /** The tag <html lang> should carry, so the page announces itself correctly. */
  var LANG_TAG = { en: "en", zh: "zh-CN", vi: "vi" };

  var listeners = [];

  // ── Dictionaries ─────────────────────────────────────────────────────────
  // Exact English string → translation. Keys are the trimmed text exactly as it
  // appears in the markup or the templates.
  var STRINGS_ZH = {
    // ── Shared / chrome ──
    "Switch colour theme": "切换配色主题",
    "Switch to Chinese": "切换到中文",
    "Switch to English": "切换到英文",
    "Overview": "概览",
    "Build": "构建",
    "API keys": "API 密钥",
    "API key": "API 密钥",
    "Models": "模型",
    "Playground": "试验场",
    "Billing": "计费",
    "Usage": "用量",
    "Wallet": "钱包",
    "Referral": "推荐",
    "Earn tokens": "赚取令牌",
    "Earn free tokens": "赚取免费令牌",
    "Open tasks": "打开任务",
    "Available providers": "可用渠道",
    "Open": "打开",
    "No providers are available right now.": "当前没有可用的渠道。",
    "No tasks yet. Open a provider below to start earning.": "暂无任务。打开下方渠道开始赚取。",
    "Your task history": "任务记录",
    "Earned": "已获得",
    "In progress": "进行中",
    "Not completed": "未完成",
    "Screened": "已筛选",
    "Reversed": "已撤销",
    "Complete tasks, earn tokens": "完成任务，赚取令牌",
    "Complete surveys and offers to earn free-model tokens — no payment needed.":
      "完成问卷和任务即可赚取免费模型令牌 —— 无需付费。",
    "No tasks yet. Open the wall to start earning.": "暂无任务。打开任务页开始赚取。",
    "Not available": "不可用",
    "Earning tokens by completing tasks is not enabled on this gateway.":
      "此网关未开启通过完成任务赚取令牌。",
    "Complete short surveys and offers — no payment needed.": "完成简短的问卷和任务 —— 无需付费。",
    "Complete short surveys and offers to top up your free-model allowance — no card, no payment.":
      "完成简短的问卷和任务，即可增加你的免费模型额度 —— 无需银行卡，无需付费。",
    "Start earning": "开始赚取",
    "Account": "账户",
    "Settings": "设置",
    "Credit": "余额",
    "Sign out": "退出登录",
    "Sign in": "登录",
    "Sign up": "注册",
    "Get started": "开始使用",
    "Docs": "文档",
    "Source": "源代码",
    "Source on GitHub": "GitHub 源代码",
    "Terms": "条款",
    "Privacy": "隐私",
    "Pricing": "价格",
    "How it works": "工作原理",
    "Loading…": "加载中…",
    "Save": "保存",
    "Cancel": "取消",
    "Close": "关闭",
    "Confirm": "确认",
    "Delete": "删除",
    "Edit": "编辑",
    "Test": "测试",
    "Testing…": "测试中…",
    "Refresh": "刷新",
    "Create key": "创建密钥",
    "Copy": "复制",
    "Copy key": "复制密钥",
    "Done": "完成",
    "Enable": "启用",
    "Disable": "禁用",
    "Enabled": "已启用",
    "Disabled": "已禁用",
    "Save changes": "保存更改",
    "Save profile": "保存资料",
    "Save alert": "保存提醒",
    "Nothing changed.": "没有任何更改。",
    "Something went wrong": "出错了",
    "Remove from the combo": "从组合中移除",
    "Move up": "上移",
    "Move down": "下移",
    "Nothing selected yet.": "尚未选择任何项。",
    "Nothing to choose from yet.": "暂无可选项。",
    "Filter…": "筛选…",
    "Close dialog": "关闭对话框",
    "Network": "网络",
    "network": "网络",
    "On": "开启",
    "Off": "关闭",
    "Free": "免费",
    "free": "免费",
    "paid": "付费",
    "Paid": "已支付",
    "Pending": "待处理",
    "Approved": "已批准",
    "Declined": "已拒绝",
    "Rejected": "已拒绝",
    "Failed": "失败",
    "Failing": "异常",
    "Healthy": "正常",
    "Degraded": "降级",
    "Idle": "空闲",
    "Unused": "未使用",
    "Unavailable": "不可用",
    "Ready": "就绪",
    "Refunded": "已退款",
    "Cancelled": "已取消",
    "Not completed": "未完成",
    "Awaiting payment": "等待付款",
    "Active": "有效",
    "Expired": "已过期",
    "Working": "可用",
    "Untested": "未测试",
    "disabled": "已禁用",
    "hidden": "隐藏",
    "admin": "管理员",
    "test": "测试",
    "Live": "上线",
    "Not configured": "未配置",
    "Test mode": "测试模式",
    "Started": "已开始",

    // ── Landing (portal) ──
    "Live gateway ·": "在线网关 ·",
    "models online": "个模型在线",
    "One endpoint,": "一个端点，",
    "every model.": "尽览所有模型。",
    "Point your OpenAI or Anthropic client at a single URL and route to any model behind it. Automatic failover, per-token billing, and one key to rotate — not forty.":
      "将你的 OpenAI 或 Anthropic 客户端指向一个 URL，即可路由到其背后的任意模型。自动故障转移、按 token 计费，用一个密钥轮换，而不是四十个。",
    "OpenAI, Anthropic & Responses compatible": "兼容 OpenAI、Anthropic 与 Responses",
    "No card required to start": "无需银行卡即可开始",
    "Cancel by deleting your key": "删除密钥即取消",
    "one call, any provider": "一次调用，任意供应商",
    "your app": "你的应用",
    "Spend today": "今日花费",
    "Models published": "已发布模型",
    "Paid models": "付费模型",
    "Paid model": "付费模型",
    "Free models": "免费模型",
    "Free model": "免费模型",
    "API surfaces": "API 接口",
    "Three lines to production": "三行接入生产",
    "No SDK to learn, no proxy to run, no provider keys in your app.":
      "无需学习 SDK，无需运行代理，应用里也不放供应商密钥。",
    "Create a key": "创建密钥",
    "Sign up and mint a key. Attach the models it may reach, or leave it open to everything published.":
      "注册并生成密钥。为其绑定可访问的模型，或放开全部已发布的模型。",
    "Point your client": "指向你的客户端",
    "Change one URL. Existing OpenAI and Anthropic SDKs work unchanged — just swap the base URL and key.":
      "只改一个 URL。现有的 OpenAI 与 Anthropic SDK 原样可用——只需替换 base URL 和密钥。",
    "Ship and watch": "上线并观察",
    "Failover, retries and per-token accounting happen at the gateway. Watch spend and latency in the portal.":
      "故障转移、重试和按 token 计量都在网关处完成。在门户中查看花费与延迟。",
    "Before": "之前",
    "After": "之后",
    "Every provider, one catalogue": "所有供应商，一个目录",
    "Combos route across the providers below with failover, so one dead endpoint never becomes your outage.":
      "组合会在下方各供应商之间带故障转移地路由，因此单个端点宕机不会变成你的故障。",
    "Built for the parts that hurt": "专为痛点而建",
    "The gateway handles the failure modes, the metering and the keys.":
      "网关负责处理故障模式、计量与密钥。",
    "Bring any client": "任意客户端皆可接入",
    "OpenAI Chat Completions, the Responses API, and Anthropic Messages all land on the same gateway. No SDK changes.":
      "OpenAI Chat Completions、Responses API 与 Anthropic Messages 都汇聚到同一网关。无需改动 SDK。",
    "Routing that fails over": "可故障转移的路由",
    "Bundle models into a combo with fallback, round-robin, weighted or fusion strategies. A failing endpoint is skipped, not surfaced.":
      "将多个模型打包成组合，支持回退、轮询、加权或融合策略。失败的端点会被跳过，而不会暴露给你。",
    "Metered per token": "按 token 计量",
    "A credit wallet priced per model, with spend, tokens and latency logged per request and per key.":
      "按模型定价的余额钱包，按请求和密钥记录花费、token 与延迟。",
    "Keys you control": "由你掌控的密钥",
    "Scope a key to specific models, set request and token caps, rotate it in one click, and see what each key spent.":
      "将密钥限定到特定模型，设置请求与 token 上限，一键轮换，并查看每个密钥的花费。",
    "Prompt caching preserved": "保留提示缓存",
    "Cache breakpoints survive the hop, and cached tokens are billed at their own rate — a cache read costs a fraction of fresh input — so the saving is visible on every request.":
      "缓存断点可跨越跳转保留，缓存 token 按其自身费率计费——缓存读取只是新输入的一小部分——因此每次请求都能看到节省。",
    "Usage you can audit": "可审计的用量",
    "Filter the request log by model, key and outcome, then export the whole filtered history as CSV for your own books.":
      "按模型、密钥和结果筛选请求日志，再将整个筛选后的历史导出为 CSV 存档。",
    "Pay for tokens, nothing else": "只为 token 付费，别无其他",
    "No subscription, no per-seat fee, no minimum. Prices are per million tokens and shown up front.":
      "无订阅、无按席位收费、无最低消费。价格按百万 token 计，且提前明示。",
    "Every account starts with welcome credit. Run out and paid models pause — free models keep working, and nothing is charged without a balance.":
      "每个账户都从欢迎额度开始。用完后付费模型会暂停——免费模型仍可用，且余额为零时不会产生任何扣费。",
    "Questions": "常见问题",
    "Do I need to change my code?": "我需要改代码吗？",
    "Usually one line. Set the base URL to your gateway and use a": "通常只需一行。将 base URL 指向你的网关，并使用一个",
    "key. OpenAI and Anthropic SDKs work as they are; if you call the REST API directly, the request shape is unchanged.":
      "密钥。OpenAI 与 Anthropic SDK 原样可用；若你直接调用 REST API，请求结构不变。",
    "What happens when a provider goes down?": "供应商宕机时会怎样？",
    "A combo lists several models. If one fails, the request is retried against the next before your client ever sees an error, and the failed endpoint is cooled down rather than retried into the ground.":
      "组合会列出多个模型。若某个失败，请求会在客户端看到错误之前重试下一个，失败的端点会被冷却，而不是无休止地重试。",
    "How is usage billed?": "用量如何计费？",
    "Per token, at the price shown for each model — input and output priced separately. Spend is written to your ledger per request, and the portal shows it by model, by key and by day.":
      "按 token，以每个模型标示的价格计费——输入与输出分别定价。每次请求的花费都会写入你的账本，门户按模型、按密钥、按天展示。",
    "Can I limit what a key reaches?": "我能限制密钥的可用范围吗？",
    "Yes. Scope a key to specific models and set request or token caps. Each key's spend is tracked separately, so a runaway script is identifiable from the portal.":
      "可以。将密钥限定到特定模型，并设置请求或 token 上限。每个密钥的花费单独追踪，因此失控的脚本可从门户中识别。",
    "Is my prompt data stored?": "我的提示数据会被存储吗？",
    "Requests are logged as metadata — model, tokens, status, latency, cost. Prompt and completion text is not retained. See the":
      "请求仅作为元数据记录——模型、token、状态、延迟、花费。提示与回复正文不会被保留。参见",
    "privacy policy": "隐私政策",
    "What if I need more credit?": "如果我的额度不够怎么办？",
    "Request a top-up from the Wallet tab. The operator reviews it and your balance is credited; you can also set a low-balance email alert so it never runs dry unannounced.":
      "在「钱包」标签页申请充值。运营者审核后为你的余额充值；你还可以设置低余额邮件提醒，以免在不知情时额度耗尽。",
    "Credit is prepaid and non-refundable, including unspent balance. This gateway is a personal project, not a company — see the":
      "额度为预付制且不可退款，未用完的余额也不例外。本网关是个人项目，而非公司——参见",
    "Is this a company?": "这是一个公司吗？",
    "No. lbrouter is run by one individual as a personal project — no staff, no support desk, no service-level commitment. It is offered as-is because it is useful, not as a business. Questions go to":
      "不是。lbrouter 由个人作为业余项目运营——没有员工、没有客服台、没有服务等级承诺。它因有用而按现状提供，并非作为一门生意。问题请联系",
    "Can I get a refund?": "可以退款吗？",
    "No. Credit is prepaid and non-refundable, including an unspent balance and any credit left when an account is closed. Full detail is in the":
      "不可以。额度为预付制且不可退款，包括未用完的余额以及账户关闭时剩余的任何额度。完整说明见",
    "Contact": "联系",
    "is a personal project run by one individual — not a company.":
      "是由个人运营的业余项目——并非公司。",
    "Credit is prepaid and non-refundable.": "额度为预付制且不可退款。",
    "Contact:": "联系：",
    "Start routing in a minute.": "一分钟内开始路由。",
    "Create an account, mint a key, change one URL.": "创建账户，生成密钥，改一个 URL。",
    "Create free account": "创建免费账户",

    // ── Auth ──
    "← Back to home": "← 返回首页",
    "Welcome back": "欢迎回来",
    "Sign in to manage your keys and credit.": "登录以管理你的密钥与余额。",
    "or with email": "或使用邮箱",
    "Name": "姓名",
    "Email": "邮箱",
    "Password": "密码",
    "Remember me": "记住我",
    "Forgot password?": "忘记密码？",
    "🎁 You were invited — sign up to claim your bonus credit.":
      "🎁 你被邀请加入——注册即可领取奖励额度。",
    "New here?": "第一次来？",
    "Already have an account?": "已有账户？",
    "Create an account": "创建账户",
    "Create your account": "创建你的账户",
    "Start routing to every model with one key.": "用一个密钥路由到所有模型。",
    "Create account": "创建账户",
    "I agree to the Terms of Service and Privacy Policy.": "我同意服务条款和隐私政策。",
    "Please agree to the Terms of Service and Privacy Policy to create an account.":
      "请先同意服务条款和隐私政策才能创建账户。",
    "One endpoint, every model": "一个端点，所有模型",
    "Point your OpenAI or Anthropic client at lbrouter, pick a model combo, and pay only for what you route.":
      "将你的 OpenAI 或 Anthropic 客户端指向 lbrouter，选择一个模型组合，只为所路由的用量付费。",
    "Continue with Google": "使用 Google 继续",
    "Continue with Github": "使用 GitHub 继续",
    "Continue with GitHub": "使用 GitHub 继续",

    // ── Overview ──
    "Account overview": "账户概览",
    "Balance, usage over the last 24 hours, and where to go next.":
      "余额、过去 24 小时的用量，以及接下来的去向。",
    "Credit balance": "账户余额",
    "Healthy": "正常",
    "Empty": "已用尽",
    "Low — top up soon": "偏低——请尽快充值",
    "Burn rate ·": "消耗速率 ·",
    "Runway ·": "可用时长 ·",
    "Add funds": "充值",
    "Requests": "请求",
    "Tokens": "令牌",
    "Spend": "花费",
    "Recent activity": "最近活动",
    "View all": "查看全部",
    "When": "时间",
    "Model": "模型",
    "Status": "状态",
    "No requests yet": "暂无请求",
    "Your first call will appear here. The example below is ready to paste.":
      "你的第一次调用会出现在这里。下方的示例可直接粘贴。",
    "First request": "首个请求",
    "First request — create a key to begin": "首个请求——创建一个密钥即可开始",
    "Create an API key": "创建 API 密钥",

    // ── API keys ──
    "Keys authenticate your clients. Each carries the models attached to it, and its secret is displayed once, at creation.":
      "密钥用于认证你的客户端。每个密钥携带所绑定的模型，其密文仅在创建时显示一次。",
    "No keys yet": "暂无密钥",
    "Create a key, attach a model, and start routing.": "创建密钥，绑定模型，开始路由。",
    "All public models": "全部公开模型",
    "Usage": "用量",
    "Rotate": "轮换",
    "Last used": "最近使用",
    "Last 30 days": "最近 30 天",
    "never": "从未",
    "Name the key and pick which models it may call. Leave everything unchecked to allow every public model.":
      "为密钥命名，并选择它可调用的模型。全部不勾选则允许所有公开模型。",
    "Label": "标签",
    "Unchecked = all public models.": "不勾选 = 全部公开模型。",
    "Key created": "密钥已创建",
    "This is the only time the secret is shown. Store it in your secret manager before closing.":
      "这是唯一一次显示密文。关闭前请存入你的密钥管理器。",
    "Key copied to clipboard.": "密钥已复制到剪贴板。",
    "Attach models": "绑定模型",
    "The key can call any model checked here. Leave all unchecked to allow every public model.":
      "该密钥可调用此处勾选的任意模型。全部不勾选则允许所有公开模型。",
    "Model access updated.": "模型访问已更新。",
    "Rotate this key?": "轮换此密钥？",
    "The old secret stops working immediately. You'll get a new one to copy.":
      "旧密文将立即失效。你将获得一个新的可复制密钥。",
    "Delete this key?": "删除此密钥？",
    "Any app using it will stop working. This can't be undone.":
      "使用它的应用将停止工作。此操作无法撤销。",
    "Key deleted. Requests using it will now fail.": "密钥已删除。使用它的请求现在会失败。",
    "No request through this key yet.": "该密钥尚无请求。",
    "Failures": "失败",
    "Latency": "延迟",
    "Shared IPs": "共享 IP",
    "Requests per minute (this combo)": "每分钟请求数（此组合）",
    "Tokens per minute (this combo)": "每分钟 token 数（此组合）",
    "Per API key. 0 means no combo-specific cap — the platform's default requests-per-minute (Settings → User portal) applies.": "按每个 API 密钥计。0 表示不对此组合单独限流——将应用平台默认的每分钟请求数（设置 → 用户门户）。",
    "Across all callers of this combo. 0 means unlimited. Counted from the request's estimated prompt size.": "此组合的所有调用者合计。0 表示不限。按请求的预估提示长度计。",

    "Proxy / VPN IPs": "代理 / VPN IP",
    "No two accounts share a real address in this window": "此窗口内没有两个账户共用同一真实地址",
    "No two accounts share an address in this window": "此窗口内没有两个账户共用同一地址",
    "Close": "关闭",
    "No models are published yet. Ask the admin to publish a combo.":
      "尚未发布任何模型。请让管理员发布一个组合。",
    "No models are published yet.": "尚未发布任何模型。",
    "My key": "我的密钥",

    // ── Catalog (portal) ──
    "Shared models you can attach to an API key, with their prices and live health.":
      "可绑定到 API 密钥的共享模型，含价格与实时健康状态。",
    "No models published": "尚未发布模型",
    "The operator has not shared any models yet. They will appear here as soon as they do.":
      "运营者尚未共享任何模型。发布后会立即出现在这里。",
    "Input": "输入",
    "Output": "输出",
    "No charge for this model": "此模型不收费",
    "Free within your free-token budget — shared across all free models.": "在免费 Token 额度内免费 —— 所有免费模型共用同一额度。",
    "Claim yours": "立即领取",
    "Use any free model on the gateway, on the house. No card, no subscription — mint a key and start in a minute.": "免费使用网关上的任意免费模型，由我们请客。无需银行卡、无需订阅 —— 生成密钥即可在一分钟内开始。",
    "You have used your free-token budget. Paid models still work if you have credit, or wait for it to reset.": "你的免费 Token 额度已用完。若账户有余额，付费模型仍可使用，或等待额度重置。",
    "All free models draw from this same allowance. Paid models are billed to your credit instead.": "所有免费模型都从这一份额度中扣除。付费模型则从你的余额中计费。",
    "Model id": "模型 ID",
    "Try it": "试一试",
    "Best value": "最佳性价比",
    "Copy the id to use in a request": "复制 ID 以在请求中使用",
    "Billing default — the operator has not set this cache price.":
      "计费默认值——运营者尚未设置此缓存价格。",
    "Cache read": "缓存读取",
    "Requests": "请求数",
    "Tokens": "Token 数",
    "/ min": "/ 分钟",
    "Per API key": "按每个 API 密钥",
    "Across all callers of this model": "此模型的所有调用者合计",
    "Cache write": "缓存写入",
    "Copied": "已复制",
    "Copy this id:": "复制此 ID：",

    // ── Playground (portal) ──
    "Try a model without writing any code.": "无需编写任何代码即可试用模型。",
    "The operator hasn't shared any models yet.": "运营者尚未共享任何模型。",
    "Send a message through the gateway to any shared model — no code, no key to pick.":
      "通过网关向任意共享模型发送消息——无需代码，无需挑选密钥。",
    "Billed to your credit on a paid model · free models cost nothing.":
      "付费模型会从你的余额扣费 · 免费模型不花钱。",
    "Type a message below to try the model.": "在下方输入消息以试用该模型。",
    "Say hello…": "说声你好…",
    "Send": "发送",
    "This model is paid and your balance is empty — switch to a free model, or top up on the Wallet tab.":
      "此模型为付费模型且你的余额为空——请切换至免费模型，或在「钱包」标签页充值。",
    "Request failed.": "请求失败。",
    "(empty response)": "（空响应）",

    // ── Usage (portal) ──
    "Filters": "筛选",
    "Date range": "日期范围",
    "24 hours": "24 小时",
    "7 days": "7 天",
    "30 days": "30 天",
    "Custom": "自定义",
    "From": "从",
    "To": "至",
    "Key": "密钥",
    "All models": "全部模型",
    "All keys": "全部密钥",
    "All": "全部",
    "Successful": "成功",
    "Failed": "失败",
    "Download CSV": "下载 CSV",
    "Spend by model": "按模型的花费",
    "Spend by key": "按密钥的花费",
    "Per day": "每日",
    "Request log": "请求日志",
    "No activity in this period. Widen the date range or clear the filters.":
      "此期间无活动。放宽日期范围或清除筛选。",
    "No requests match these filters": "没有符合筛选条件的请求",
    "Previous": "上一页",
    "Next": "下一页",
    "Preparing…": "准备中…",
    "Preparing your download.": "正在准备你的下载。",
    "Paid models only": "仅付费模型",
    "No activity in this period.": "此期间无活动。",

    // ── Wallet (portal) ──
    "Balance, burn rate, and every credit movement.": "余额、消耗速率，以及每一笔额度变动。",
    "no billable activity": "无可计费活动",
    "Your balance is at or below the": "你的余额已达到或低于你设置的",
    "alert you set. Paid models will pause if it reaches zero; free models keep working.":
      "提醒阈值。若降至零，付费模型会暂停；免费模型仍可用。",
    "Added": "已充值",
    "Billed": "已扣费",
    "all-time": "历史累计",
    "in grants and welcome credit": "来自赠金与欢迎额度",
    "over 30 days": "近 30 天",
    "Paid models ·": "付费模型 ·",
    "credited back": "已返还",
    "Transactions": "交易",
    "Type": "类型",
    "Note": "备注",
    "Amount": "金额",
    "Balance": "余额",
    "Receipt": "收据",
    "No transactions yet. Credit added to your account will appear here.":
      "暂无交易。充入你账户的额度会出现在这里。",
    "Top-up": "充值",
    "Deposit bonus": "充值赠送",
    "Adjustment": "调整",
    "Welcome credit": "欢迎额度",
    "Date": "日期",
    "Reference": "参考号",
    "Balance after": "变更后余额",
    "Transaction ID": "交易 ID",
    "no reference": "无参考号",
    "Top-up requests": "充值申请",
    "Add funds": "充值",
    "Send the operator a top-up request. Your balance is credited when they approve it, and you are emailed either way.":
      "向运营者发送充值申请。批准后你的余额会被充值，无论结果如何都会邮件通知你。",
    "Quick amounts": "快捷金额",
    "Amount (USD)": "金额（USD）",
    "Message (optional)": "留言（可选）",
    "Anything the operator should know": "运营者需要了解的信息",
    "Submit request": "提交申请",
    "Request submitted — you will be emailed once it is reviewed.":
      "申请已提交——审核后会邮件通知你。",
    "Enter an amount greater than zero.": "请输入大于零的金额。",
    "Online payments": "在线支付",
    "Card (Waffo)": "银行卡（Waffo）",
    "Card (Stripe)": "银行卡（Stripe）",
    "PayPal": "PayPal",
    "Partly refunded": "部分退款",
    "Credit to buy (USD)": "购买额度（USD）",
    "Pay with": "支付方式",
    "Continue to payment": "继续付款",
    "Ask the operator for credit": "向运营者申请额度",
    "Can't pay online?": "无法在线支付？",
    "Any tax the provider adds is shown on its page; your wallet receives the full amount chosen.":
      "供应商附加的任何税费都会在其页面显示；你的钱包会收到所选的全额。",
    "Pay online and the credit lands on your wallet as soon as the payment provider confirms it — usually within seconds.":
      "在线支付，支付供应商确认后额度会立即进入你的钱包——通常只需几秒。",
    "Choose an amount and a payment method.": "选择金额和支付方式。",
    "Could not start the payment.": "无法发起支付。",
    "Payment cancelled — nothing was charged.": "支付已取消——未产生任何扣费。",
    "Confirming your PayPal payment…": "正在确认你的 PayPal 付款…",
    "Waiting for the payment provider to confirm…": "正在等待支付供应商确认…",
    "The payment did not go through — nothing was charged.":
      "支付未完成——未产生任何扣费。",
    "Still waiting on the payment provider — the credit will appear here as soon as they confirm it.":
      "仍在等待支付供应商——确认后额度会立即显示在这里。",

    // ── Settings (portal) ──
    "Account details, billing alerts, and sign-in security.":
      "账户信息、账单提醒与登录安全。",
    "Profile": "个人资料",
    "Display name": "显示名称",
    "Your name": "你的名字",
    "Contact the operator to change the address on this account.":
      "如需更改此账户的邮箱地址，请联系运营者。",
    "Account ID": "账户 ID",
    "Member since": "注册于",
    "Low-balance alert": "低余额提醒",
    "We email you when your balance falls below this amount, once per dip.":
      "当余额低于此金额时，我们会邮件通知你，每次低于阈值仅一次。",
    "We email you when your balance falls below this amount, once per dip. Leave blank to turn the alert off.":
      "当余额低于此金额时，我们会邮件通知你，每次低于阈值仅一次。留空则关闭提醒。",
    "Leave blank to turn the alert off.": "留空则关闭提醒。",
    "Threshold (USD)": "阈值（USD）",
    "Sign-in": "登录",
    "Your password is used to sign in to this portal. Rotating your API keys is separate, under API keys.":
      "你的密码用于登录此门户。轮换 API 密钥是另一回事，位于「API 密钥」下。",
    "You signed in with a social account. Setting a password also lets you sign in with your email address.":
      "你使用了社交账号登录。设置密码后，你也可以用邮箱地址登录。",
    "Current password": "当前密码",
    "New password": "新密码",
    "Confirm new password": "确认新密码",
    "At least 8 characters": "至少 8 个字符",
    "Change password": "更改密码",
    "Set password": "设置密码",
    "Profile saved.": "资料已保存。",
    "Alert saved.": "提醒已保存。",
    "Alert turned off.": "提醒已关闭。",
    "Password updated.": "密码已更新。",
    "Password must be at least 8 characters.": "密码至少需要 8 个字符。",
    "The passwords don't match.": "两次输入的密码不一致。",

    // ── Referral (portal) ──
    "The referral programme is not enabled on this gateway.":
      "此网关未启用推荐计划。",
    "Not available": "不可用",
    "Share your link. When someone signs up with it, both accounts are credited.":
      "分享你的链接。当有人通过它注册时，双方账户都会获得额度。",
    "You've earned": "你已获得",
    "friend": "位好友",
    "friends joined": "位好友已加入",
    "Your invite link": "你的邀请链接",
    // Referral reward sentence — rendered around a <b> amount, so it arrives as
    // several text nodes; each fragment is translated on its own.
    "Your friend gets": "你的朋友可获得",
    "and you get": "你也可获得",
    "when they sign up.": "，成功注册后即到账。",
    "You get": "你可获得",
    "in credit for each friend who signs up.": "，每位好友注册后即到账。",
    "in credit when they sign up with your link.": "，通过你的链接注册后即到账。",
    "Copy link": "复制链接",
    "Or share your code:": "或分享你的代码：",
    "Only genuine sign-ups count: a new account from an IP address you have already referred from is recorded but earns no credit.":
      "仅真实注册计入：来自你已推荐过的 IP 地址的新账户会被记录，但不会获得奖励。",
    "Accounts you have referred": "你推荐的账户",
    "Joined": "加入时间",
    "Reward": "奖励",
    "No referrals yet. Share your link to get started.": "尚无推荐。分享你的链接开始吧。",
    "Invite link copied": "邀请链接已复制",
    "not counted": "未计入",

    // ── Modals / misc (portal) ──
    "We sent a code to": "我们已发送验证码至",
    "Enter it to activate your account.": "输入它以激活你的账户。",
    "Confirm your email": "确认你的邮箱",
    "Verification code": "验证码",
    "Resend code": "重新发送验证码",
    "Verify": "验证",
    "Enter the code from your email.": "请输入邮件中的验证码。",
    "A new code is on its way.": "新的验证码正在发送。",
    "Reset your password": "重置密码",
    "Enter your email and we'll send a reset code.": "输入你的邮箱，我们会发送重置验证码。",
    "Send reset code": "发送重置验证码",
    "Enter your email.": "请输入你的邮箱。",
    "If that account exists, a reset code is on its way.":
      "如果该账户存在，重置验证码正在发送。",
    "Set a new password": "设置新密码",
    "Paste the code from your email and choose a new password.":
      "粘贴邮件中的验证码，并选择新密码。",
    "Reset code": "重置验证码",
    "code from email": "邮件中的验证码",
    "Set password & sign in": "设置密码并登录",
    "Enter the reset code from your email.": "请输入邮件中的重置验证码。",
    "Signed in": "已登录",

    // ── Error / state ──
    "Could not load this page": "无法加载此页面",
    "The request failed.": "请求失败。",
    "Try again": "重试",
    "No models published yet — check back soon.": "尚未发布模型——请稍后再来。",
    "Paid models": "付费模型",
    "/ M in": "/ 百万 输入",
    "/ M out": "/ 百万 输出",
    "per M in/out": "每百万 输入/输出",
    "Requests": "请求",

    // ── Admin dashboard — shell ──
    "Enter the admin password to continue.": "输入管理员密码以继续。",
    "Admin password": "管理员密码",
    "Wrong password.": "密码错误。",
    "Session expired — sign in again.": "会话已过期——请重新登录。",
    "Reload everything": "重新加载全部",
    "Connect an app": "连接应用",
    "Connections": "连接",
    "Combos": "组合",
    "API Keys": "API 密钥",
    "Catalog": "目录",
    "Users": "用户",
    "Requests": "申请",
    "Payments": "支付",
    "Proxies": "代理",

    // ── Admin — stats / connections ──
    "connections live": "个连接在线",
    "cooling down": "个冷却中",
    "need a key": "个需要密钥",
    "combos": "个组合",
    "requests (24h)": "个请求（24 小时）",
    "success rate": "成功率",
    "No connections yet": "暂无连接",
    "Add an API key, or sign in to an account that includes model access.":
      "添加 API 密钥，或登录包含模型访问权的账户。",
    "Add your first API key": "添加你的第一个 API 密钥",
    "Try another name, or clear the search to see everything.":
      "试试其他名称，或清除搜索以查看全部。",
    "All providers": "全部供应商",
    "Edit endpoint": "编辑端点",
    "Add API key": "添加 API 密钥",
    "Add account": "添加账户",
    "ready": "就绪",
    "cooling": "冷却",
    "failing": "异常",
    "no key": "无密钥",
    "connection": "个连接",
    "connections": "个连接",
    "model": "个模型",
    "models": "个模型",
    "Endpoints": "端点",

    // ── Admin — connection card ──
    "No credential": "无凭据",
    "Cooling down": "冷却中",
    "Account": "账户",
    "Models": "模型",
    "Test": "测试",
    "Edit": "编辑",
    "Re-sign in": "重新登录",
    "Delete": "删除",
    "No usable credential stored. Edit this connection and enter the key again.":
      "未存储可用凭据。编辑此连接并重新输入密钥。",
    "Clear now": "立即清除",
    "not tested individually": "未单独测试",
    "tested ok": "测试通过",
    "test failed": "测试失败",
    "via": "经由",
    "key": "密钥",
    "weight": "权重",
    "priority": "优先级",
    "never used": "从未使用",
    "req": "次请求",

    // ── Admin — add key modal ──
    "Add an API key": "添加 API 密钥",
    "Provider": "供应商",
    "Endpoint name (optional)": "端点名称（可选）",
    "Model prefix": "模型前缀",
    "Endpoint": "端点",
    "Endpoint URL": "端点 URL",
    "API key": "API 密钥",
    "API key (optional)": "API 密钥（可选）",
    "Label (optional)": "标签（可选）",
    "Weight": "权重",
    "Add connection": "添加连接",
    "Enter a new endpoint": "输入新端点",
    "Pick a provider.": "请选择供应商。",
    "Choose a saved endpoint or enter a new endpoint URL.":
      "选择一个已保存的端点，或输入新的端点 URL。",
    "The endpoint must start with http:// or https://": "端点必须以 http:// 或 https:// 开头",
    "Enter this provider's endpoint URL.": "请输入此供应商的端点 URL。",
    "Enter the API key.": "请输入 API 密钥。",
    "Connection added.": "连接已添加。",
    "Test it now?": "现在测试？",
    "lbrouter can send one tiny request to confirm the key works, then pull the list of models this account can use.":
      "lbrouter 会发送一个极小的请求来确认密钥可用，然后拉取该账户可用的模型列表。",
    "Test and scan models": "测试并扫描模型",
    "Later": "稍后",
    "Could not add connection": "无法添加连接",
    "Endpoint saved.": "端点已保存。",
    "Could not save the endpoint": "无法保存端点",
    "Save endpoint": "保存端点",
    "Enter the endpoint URL.": "请输入端点 URL。",
    "Endpoint name": "端点名称",

    // ── Admin — edit connection ──
    "Edit connection": "编辑连接",
    "Replace API key": "替换 API 密钥",
    "Leave blank to keep the current key": "留空以保留当前密钥",
    "Priority": "优先级",
    "Request pacing": "请求节流",
    "Max concurrent requests": "最大并发请求数",
    "Minimum gap between requests (ms)": "请求间最小间隔（毫秒）",
    "Extra random gap (ms)": "额外随机间隔（毫秒）",
    "Route through proxies": "经由代理路由",
    "Proxy selection": "代理选择",
    "No proxies configured.": "未配置代理。",
    "Untick every proxy to send traffic direct.": "取消勾选所有代理以直接发送流量。",
    "Save changes": "保存更改",
    "Saved.": "已保存。",
    "Could not save": "无法保存",
    "saved": "已保存",

    // ── Admin — test / models ──
    "Testing…": "测试中…",
    "Test failed": "测试失败",
    "Unknown error": "未知错误",
    "Models": "模型",
    "Add manually": "手动添加",
    "Scan from provider": "从供应商扫描",
    "Only enabled models are routed to and offered when building a combo. Testing one sends it a real one-word request on this connection.":
      "只有启用的模型才会被路由，并在构建组合时提供。测试某个模型会在该连接上发送一个真实的单字请求。",
    "Filter by id…": "按 ID 筛选…",
    "No models yet.": "尚无模型。",
    "Nothing matches": "没有匹配项",
    "disabled": "已禁用",
    "Disable": "禁用",
    "Enable": "启用",
    "Remove this model?": "移除此模型？",
    "Use Disable to keep it in the list.": "使用「禁用」可将其保留在列表中。",
    "Used the built-in list": "使用了内置列表",
    "Enter models": "输入模型",
    "One model id per line": "每行一个模型 ID",
    "Save models": "保存模型",
    "Could not save models": "无法保存模型",
    "Cooldown cleared.": "冷却已清除。",
    "Delete connection?": "删除连接？",
    "and its stored credential will be removed.": "及其存储的凭据将被移除。",
    "Deleted.": "已删除。",

    // ── Admin — OAuth ──
    "No account logins available": "无可用账户登录",
    "None of the configured providers support OAuth sign-in.":
      "已配置的供应商均不支持 OAuth 登录。",
    "Sign in with an account": "使用账户登录",
    "Start sign-in": "开始登录",
    "Could not start sign-in": "无法开始登录",
    "Paste the URL you were redirected to.": "粘贴你被重定向到的 URL。",
    "Signed in — connection created.": "已登录——连接已创建。",
    "Sign-in failed": "登录失败",

    // ── Admin — combos ──
    "No combos yet": "暂无组合",
    "A combo bundles several models behind one name, with a routing strategy of your choice.":
      "组合将多个模型打包在一个名称背后，并采用你选择的路由策略。",
    "Create a combo": "创建组合",
    "judge:": "评判：",
    "Copy id": "复制 ID",
    "New combo": "新建组合",
    "Name": "名称",
    "Strategy": "策略",
    "Models in this combo": "此组合中的模型",
    "Priority order": "优先级顺序",
    "Judge model (fusion only)": "评判模型（仅融合）",
    "Sticky requests (round-robin only)": "粘性请求（仅轮询）",
    "Note (optional)": "备注（可选）",
    "What is this combo for?": "这个组合用于什么？",
    "Create combo": "创建组合",
    "Give the combo a name.": "请为组合命名。",
    "Select at least one model.": "请至少选择一个模型。",
    "Could not save combo": "无法保存组合",
    "Tick the models to include. The order they run in is set in the list below.":
      "勾选要包含的模型。运行顺序在下方的列表中设置。",
    "Tick a model above to add it.": "在上方勾选一个模型以添加。",
    "Traffic weights": "流量权重",
    "Save weights": "保存权重",
    "Weights saved.": "权重已保存。",
    "Could not save weights": "无法保存权重",
    "Model costs": "模型成本",
    "Save costs": "保存成本",
    "Costs saved.": "成本已保存。",
    "Could not save costs": "无法保存成本",
    "Delete combo?": "删除组合？",
    "Could not load models": "无法加载模型",
    "No models to combine": "无可组合的模型",
    "Add a connection first, then scan or enter its models. Those models become the choices here.":
      "先添加连接，然后扫描或输入其模型。这些模型会成为此处的选项。",
    "Currently in this combo": "当前在此组合中",
    "Fallback — first that works": "回退——首个可用者",
    "Round-robin — take turns": "轮询——轮流使用",
    "Weighted — share by capacity": "加权——按容量分配",
    "Fusion — ask all, judge best": "融合——全部作答，评判最优",
    "Cheapest — lowest cost that works": "最便宜——可用者中成本最低",

    // ── Admin — keys ──
    "OpenAI-Compatible": "兼容 OpenAI",
    "Anthropic-Compatible": "兼容 Anthropic",
    "Base URL": "Base URL",
    "Chat endpoint": "对话端点",
    "Responses endpoint": "Responses 端点",
    "Messages endpoint": "消息端点",
    "Model field": "模型字段",
    "No API keys yet": "暂无 API 密钥",
    "Create one and put it in your app's OpenAI API key field.":
      "创建一个，并填入你应用的 OpenAI API key 字段。",
    "Create a key": "创建密钥",
    "Rotate & copy": "轮换并复制",
    "Create an API key": "创建 API 密钥",
    "Expires in (days)": "有效期（天）",
    "Leave blank to never expire": "留空则永不过期",
    "Limit to models / combos": "限定到模型 / 组合",
    "Request limit": "请求上限",
    "Leave blank for unlimited": "留空则不限制",
    "Token limit": "Token 上限",
    "Add a connection or combo first to scope a key.":
      "先添加连接或组合以为密钥设定范围。",
    "Optional. Leave everything unchecked to allow all models and combos.":
      "可选。全部不勾选则允许所有模型与组合。",
    "Create key": "创建密钥",
    "Your new API key": "你的新 API 密钥",
    "Copy it now — it cannot be shown again.": "现在复制——它无法再次显示。",
    "Copy key": "复制密钥",
    "Copied to clipboard.": "已复制到剪贴板。",
    "Done": "完成",
    "Rotate API key?": "轮换 API 密钥？",
    "Rotate and copy": "轮换并复制",
    "Your replacement API key": "你的替换 API 密钥",
    "Delete API key?": "删除 API 密钥？",
    "Any app still using this key will immediately get 401 errors.":
      "任何仍在使用此密钥的应用会立即收到 401 错误。",
    "Connect an app to lbrouter": "将应用连接到 lbrouter",
    "lbrouter supports both OpenAI Chat Completions and Anthropic Messages clients.":
      "lbrouter 同时支持 OpenAI Chat Completions 与 Anthropic Messages 客户端。",
    "a key from the API Keys tab": "「API 密钥」标签页中的密钥",

    // ── Admin — settings / proxies ──
    "Settings": "设置",
    "Applied immediately — no restart needed.": "立即生效——无需重启。",
    "Send a test email": "发送测试邮件",
    "Confirm your SMTP settings deliver. Uses the saved values — save first if you just changed them.":
      "确认你的 SMTP 设置可以投递。使用已保存的值——若刚修改过请先保存。",
    "Send test": "发送测试",
    "Enter an address first.": "请先输入地址。",
    "Sending…": "发送中…",
    "Sent — check the inbox.": "已发送——请查收。",
    "Settings saved.": "设置已保存。",
    "The server did not report any settings.": "服务器未报告任何设置。",
    "No proxies": "无代理",
    "Proxies are optional. Add one if a provider is blocked from your network, or to give an account a stable egress IP.":
      "代理是可选的。若某供应商在你的网络被封锁，可添加代理；或为账户提供稳定的出口 IP。",
    "Add a proxy": "添加代理",
    "Proxy URL": "代理 URL",
    "Name (optional)": "名称（可选）",
    "Type": "类型",
    "Bypass list (optional)": "绕过列表（可选）",
    "Add proxy": "添加代理",
    "Proxy added.": "代理已添加。",
    "Proxy test failed": "代理测试失败",
    "Delete proxy?": "删除代理？",
    "Connections using it will fall back to a direct connection.":
      "使用它的连接将回退为直接连接。",
    "Could not delete": "无法删除",
    "Could not add proxy": "无法添加代理",
    "inactive": "未激活",
    "never tested": "从未测试",

    // ── Admin — usage ──
    "Live updates on — this tab reloads every 5s.": "实时更新已开启——此标签页每 5 秒刷新。",
    "requests": "请求",
    "success rate": "成功率",
    "avg latency": "平均延迟",
    "input tokens": "输入 token",
    "cache read": "缓存读取",
    "cache write": "缓存写入",
    "cache hit rate": "缓存命中率",
    "cache saved": "缓存节省",
    "output tokens": "输出 token",
    "failures": "失败",
    "By provider": "按供应商",
    "By model": "按模型",
    "By key": "按密钥",
    "By user": "按用户",
    "(no key)": "（无密钥）",
    "No data yet": "暂无数据",
    "Once an app calls lbrouter, every request shows up here with its provider, latency and tokens.":
      "一旦应用调用 lbrouter，每个请求都会连同供应商、延迟与 token 显示在这里。",
    "Clear the usage log?": "清除用量日志？",
    "Statistics will restart from zero. Connections and combos are untouched.":
      "统计数据将从零重新开始。连接与组合不受影响。",
    "Clear log": "清除日志",
    "(deleted key)": "（已删除的密钥）",

    // ── Admin — catalog/users/requests/payments ──
    "Nothing published yet": "尚未发布内容",
    "Publish a combo to make it a model your portal users can attach to a key.":
      "发布一个组合，使其成为门户用户可绑定到密钥的模型。",
    "Free to use": "免费使用",
    "combo deleted": "组合已删除",
    "Unpublish": "取消发布",
    "Publish a combo": "发布组合",
    "Display title": "显示标题",
    "Description": "描述",
    "Access": "访问",
    "Paid (charge credit)": "付费（扣除余额）",
    "Visibility": "可见性",
    "Public — listed to users": "公开——向用户列出",
    "Hidden — not listed": "隐藏——不列出",
    "Input price (USD per 1M tokens)": "输入价格（USD / 百万 token）",
    "Output price (USD per 1M tokens)": "输出价格（USD / 百万 token）",
    "Cache read price (USD per 1M tokens)": "缓存读取价格（USD / 百万 token）",
    "Cache write price (USD per 1M tokens)": "缓存写入价格（USD / 百万 token）",
    "Publish": "发布",
    "Users will see this as a model they can attach to a key.":
      "用户会将其视为可绑定到密钥的模型。",
    "Unpublish this combo?": "取消发布此组合？",
    "Unpublished.": "已取消发布。",
    "Could not publish": "无法发布",
    "No portal accounts yet": "暂无门户账户",
    "Email users": "给用户发邮件",
    "Email": "邮件",
    "Add credit": "充值",
    "Apply": "应用",
    "Enter a non-zero amount.": "请输入非零金额。",
    "Manage": "管理",
    "Balance": "余额",
    "joined": "注册于",
    "No recipients": "无收件人",
    "No user has an email address yet.": "尚无用户填写邮箱地址。",
    "Send to": "发送给",
    "Selected users…": "选中的用户…",
    "Recipients": "收件人",
    "Subject": "主题",
    "Message": "消息",
    // ── Email composer (rich editor + templates) ──
    "Undo": "撤销",
    "Redo": "重做",
    "Bold": "粗体",
    "Italic": "斜体",
    "Underline": "下划线",
    "Strikethrough": "删除线",
    "Bulleted list": "项目符号列表",
    "Numbered list": "编号列表",
    "Quote": "引用",
    "Monospace / code": "等宽 / 代码",
    "Divider": "分隔线",
    "Align left": "左对齐",
    "Align centre": "居中对齐",
    "Align right": "右对齐",
    "Insert link": "插入链接",
    "Clear formatting": "清除格式",
    "Edit the raw HTML": "编辑原始 HTML",
    "Preview the email": "预览邮件",
    "Start from a template": "从模板开始",
    "Templates...": "模板...",
    "Paragraph style": "段落样式",
    "Paragraph": "段落",
    "Title": "标题",
    "Heading": "小标题",
    "Subheading": "副标题",
    "HTML source": "HTML 源码",
    "Link address": "链接地址",
    "Blank": "空白",
    "Product announcement": "产品公告",
    "Scheduled maintenance": "计划维护",
    "Promotion / credit bonus": "促销 / 额度赠送",
    "Monthly digest": "月度摘要",
    "Welcome / onboarding": "欢迎 / 新手引导",
    "Feedback request": "征求反馈",
    "Billing notice": "账单通知",
    "Replace the message?": "替换消息?",
    "Replace": "替换",
    "Loading": "正在加载",
    "Write your message, or start from a template above.": "撰写消息,或从上方选择模板。",
    "Approximate rendering": "大致渲染效果——真实邮件使用同一外壳,不同客户端可能略有差异。",
    "Formatting buttons, raw HTML and a preview sit right above the message.":
      "消息上方提供格式按钮、原始 HTML 与预览。",
    "Enter a subject.": "请输入主题。",
    "Write a message.": "请输入消息。",
    "Daily sending limit": "每日发送上限",
    "Pause between messages": "消息间隔",
    "queued for after": "排队等待",
    "queued": "排队中",
    "Sent": "已发送",
    "failed": "失败",
    "Pick at least one recipient.": "请至少选择一位收件人。",
    "Could not send": "无法发送",
    "Role": "角色",
    "User": "用户",
    "operator": "运营方",
    "Admin": "管理员",
    "User updated.": "用户已更新。",
    "Could not update user": "无法更新用户",
    "Could not adjust credit": "无法调整余额",
    "No requests": "无申请",
    "Credit requests from portal users show up here.": "门户用户的额度申请会显示在这里。",
    "Approve": "批准",
    "Reject": "拒绝",
    "Approve top-up": "批准充值",
    "Reject request": "拒绝申请",
    "Note to the user (optional)": "给用户的备注（可选）",
    "Approve & credit": "批准并充值",
    "Approved and credited.": "已批准并充值。",
    "Request rejected.": "申请已拒绝。",
    "Could not resolve": "无法处理",
    "Webhook URL:": "Webhook URL：",
    "Copy URL": "复制 URL",
    "Recent webhook deliveries": "最近的 Webhook 投递",
    "No online payments yet": "暂无在线支付",
    "Checkouts started from the portal show up here, including ones that were abandoned or failed.":
      "从门户发起的结账会显示在这里，包括已放弃或失败的。",
    "Received": "接收时间",
    "Event": "事件",
    "Outcome": "结果",
    "Charged": "已收取",
    "Credited": "已充值",
    "Refunded": "已退款",
    "Partly refunded": "部分退款",
    "Could not load requests:": "无法加载申请：",
    "Could not load users:": "无法加载用户：",
    "Could not load the catalog:": "无法加载目录：",
    "Could not load payments:": "无法加载支付：",
    "Everyone with an email": "所有有邮箱的用户",
    "Everyone active with an email": "所有有邮箱的活跃用户",
    "no email (social login)": "无邮箱（社交登录）",
    "Current balance:": "当前余额：",
    // Split around a bold amount / user name — translated per fragment.
    "Enter a positive amount to top up, or a negative amount to deduct.":
      "输入正数表示充值，负数表示扣减。",
    ". Enter a positive amount to top up, or a negative amount to deduct.":
      "。输入正数表示充值，负数表示扣减。",
    "The user is told their request was declined.": "用户会被告知其申请已被拒绝。",
    "This credits": "将充值给",

    // ── Admin — static panel copy ──
    "Each connection is one account or API key. Pick a provider to open its keys, and add several for one provider to have lbrouter balance across them.":
      "每个连接对应一个账户或一个 API 密钥。点击供应商以打开其密钥；同一供应商可添加多个，以便 lbrouter 在它们之间负载均衡。",
    "A combo is a virtual model. Call it as": "组合是一个虚拟模型。以如下方式调用它",
    "and lbrouter routes across the models inside it.": "lbrouter 会在其中的模型之间路由。",
    "Search providers…": "搜索供应商…",
    "Search providers": "搜索供应商",
    "Sort: Name (A–Z)": "排序：名称（A–Z）",
    "Sort: Newest added": "排序：最新添加",
    "Sort: Oldest added": "排序：最早添加",
    "Sort providers": "排序供应商",
    "Sign in with account": "使用账户登录",
    "Keys your own apps use to call lbrouter. They are stored hashed, so a key is shown only once.":
      "你自己的应用用来调用 lbrouter 的密钥。它们以哈希形式存储，因此密钥只显示一次。",
    "Publish combos to the user portal. A published combo is a \"model\" your users can attach to a key — free, or paid by the token.":
      "将组合发布到用户门户。已发布的组合就是一个「模型」，你的用户可将其绑定到密钥——免费，或按 token 付费。",
    "Portal accounts. Top up a user's credit, change their role, or disable an account.":
      "门户账户。为用户充值额度、更改其角色，或禁用账户。",
    "Top-up requests": "充值申请",
    "Credit requests from portal users. Approve to credit their wallet, or reject with a note. They're emailed the outcome.":
      "来自门户用户的额度申请。批准即为他们的钱包充值，或附上备注拒绝。结果会邮件通知他们。",
    "Show only requests awaiting a decision": "仅显示等待处理的申请",
    "Pending only": "仅待处理",
    "Online payments": "在线支付",
    "Checkouts opened through PayPal, Stripe and Waffo, and what happened to each. Credit moves only when the provider confirms the payment; nothing here can change a wallet.":
      "通过 PayPal、Stripe 与 Waffo 发起的结账及其结果。只有在供应商确认付款后额度才会变动；此处不会更改钱包。",
    "Optional. Assign a proxy to a connection to route that account's traffic through it.":
      "可选。将代理分配给某个连接，即可让该账户的流量经由它路由。",
    "Requests routed through lbrouter, newest first.": "经由 lbrouter 路由的请求，最新在前。",
    "Reload this tab every few seconds while it is open": "此标签页打开时每隔几秒重新加载",
    "Live": "实时",
    "Last 24 hours": "最近 24 小时",
    "Last 7 days": "最近 7 天",
    "Last 30 days": "最近 30 天",
    "Clear log": "清除日志",
    "Management": "管理",
    "Use the Anthropic Messages API and set": "使用 Anthropic Messages API 并设置",
    "Combo": "组合",
    "Cache": "缓存",
    "Error": "错误",
    "In": "输入",

    // ── Settings groups (server-provided) ──
    "General": "通用",
    "User portal": "用户门户",
    "Email (SMTP)": "邮件（SMTP）",
    "Payments": "支付",

    // ── Gift codes ──
    "Gift codes": "礼品码",
    "Redeem a code": "兑换礼品码",
    "Redeemed": "已兑换",
    "Redeem": "兑换",
    "Enter a gift code.": "请输入礼品码。",
    "Code": "礼品码",
    "Type": "类型",
    "Value": "价值",
    "When": "时间",
    "Free tokens": "免费 Token",
    "Free-model tokens — extends the free allowance": "免费模型 Token — 增加免费额度",
    "Wallet credit — spendable on paid models": "钱包余额 — 可用于付费模型",
    "New gift code": "新建礼品码",
    "Create code": "创建礼品码",
    "Credit amount (USD)": "余额金额（USD）",
    "Max redemptions": "最大兑换次数",
    "Expires on (optional)": "到期日（可选）",
    "Note (optional)": "备注（可选）",
    "Add note": "添加备注",
    "Edit note": "编辑备注",
    "Note": "备注",
    "Save note": "保存备注",
    "Note saved.": "备注已保存。",
    "Note cleared.": "备注已清除。",
    "Private to you: shown on this provider's card, never sent to users or clients.": "仅你自己可见：显示在该供应商卡片上，不会发送给用户或客户端。",
    "0 = unlimited": "0 = 不限",
    "Redemptions": "兑换记录",
    "Reveal": "显示",
    "Enable": "启用",
    "Disable": "停用",
    "Active": "有效",
    "Expired": "已过期",
    "Fully redeemed": "已兑完",
    "Off": "关闭",
    "Nothing redeemed yet. Enter a code above to claim it.": "尚未兑换任何礼品码。在上方输入礼品码即可领取。",
    "No gift codes yet": "暂无礼品码",
    "Create a code to gift credit or free tokens to your users.": "创建一个礼品码，为你的用户赠送余额或免费 Token。",
    "Each code can be redeemed once per account. A code may grant wallet credit, extra free-model tokens, or both.": "每个礼品码每个账户只能兑换一次。礼品码可赠送钱包余额、额外免费 Token，或两者兼有。"
  };

  // Interpolated strings: the fixed words translate, the data rides through.
  // Each entry is [RegExpString, replacement]; the regex is built once below.
  var PATTERNS_ZH = [
    // Provider note dialogs, titled with the provider name
    ["^Add note — (.+)$", "添加备注 — $1"],
    ["^Edit note — (.+)$", "编辑备注 — $1"],
    // Portal metrics and tables
    ["^Top up (\\S+) → get (\\S+) in credit$", "充值 $1 → 获得 $2 额度"],
    ["^Each completed survey or offer pays into your (.+)\\.$", "每完成一份问卷或任务，奖励将计入你的$1。"],
    ["^Daily limit · (.+)$", "每日上限 · $1"],
    ["^(\\S+) failed$", "$1 次失败"],
    ["^(\\S+) all-time · (\\S+) requests$", "历史累计 $1 · $2 次请求"],
    ["^~?(\\d+) days$", "约 $1 天"],
    ["^~(\\d+) days$", "约 $1 天"],
    ["^(\\$[\\d.,]+)/day$", "$1/天"],
    ["^Last 30 days$", "最近 30 天"],
    ["^Last 30 days · (\\S+) failed$", "最近 30 天 · $1 次失败"],
    ["^Your current burn of (\\$[\\d.,]+)/day, (\\$[\\d.,]+) is about a week.$", ""],
    ["^Showing (\\S+)–(\\S+) of (\\S+) requests$", "显示第 $1–$2 条，共 $3 条请求"],
    ["^([\\d.,]+) in$", "输入 $1"],
    ["^([\\d.,]+) out$", "输出 $1"],
    ["^([\\d.,]+) in · ([\\d.,]+) out$", "输入 $1 · 输出 $2"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cache read$", "输入 $1 · 输出 $2 · $3 缓存读取"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cache write$", "输入 $1 · 输出 $2 · $3 缓存写入"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cache read · ([\\d.,]+) cache write$", "输入 $1 · 输出 $2 · $3 缓存读取 · $4 缓存写入"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cached$", "输入 $1 · 输出 $2 · $3 缓存"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cached · ([\\d.,]+) written$", "输入 $1 · 输出 $2 · $3 缓存 · $4 写入"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) written$", "输入 $1 · 输出 $2 · $3 写入"],
    ["^Cache saved (\\S+) · (\\d+)% off$", "缓存节省 $1 · 省 $2%"],
    ["^(\\S+) credited back$", "已返还 $1"],
    ["^\\+(\\S+) (friend|friends) joined$", "已加入 $1 位好友"],
    ["^(\\d+) friends? joined$", "$1 位好友已加入"],
    ["^Just now$", "刚刚"],
    ["^(\\d+)m ago$", "$1 分钟前"],
    ["^(\\d+)h ago$", "$1 小时前"],
    ["^(\\S+) over 30 days$", "近 30 天 $1"],
    ["^(\\S+) in grants and welcome credit$", "赠金与欢迎额度 $1"],
    ["^(\\S+) added to your balance.$", "已向你的余额增加 $1。"],
    ["^Paid models · (\\S+) credited back$", "付费模型 · 已返还 $1"],
    ["^Every account starts", null],
    ["^Balance (\\S+) — view wallet$", "余额 $1 — 查看钱包"],
    ["^Copy this id: (\\S+)$", "复制此 ID：$1"],
    ["^Copied (.+)$", "已复制 $1"],
    ["^Continue with (.+)$", "使用 $1 继续"],
    ["^Theme: (\\w+) — click for the next one$", "主题：$1 — 点击切换下一个"],
    ["^(\\d+) tokens$", "$1 个 token"],
    ["^(\\S+) of (\\S+) enabled$", "已启用 $1 / $2"],
    ["^(\\d+) of (\\d+) models$", "$1 / $2 个模型"],
    ["^(\\d+) models?$", "$1 个模型"],
    ["^‹ All providers$", "‹ 全部供应商"],
    ["^(\\d+) connections? · (\\d+) accounts? · (\\d+) API keys?$", "$1 个连接 · $2 个账户 · $3 个 API 密钥"],
    ["^(\\d+) connections? · (\\d+) accounts?$", "$1 个连接 · $2 个账户"],
    ["^(\\d+) connections? · (\\d+) API keys?$", "$1 个连接 · $2 个 API 密钥"],
    ["^weight ([\\d.]+) · priority (\\d+)$", "权重 $1 · 优先级 $2"],
    ["^pacing (.*) \\(custom\\)$", "节流 $1（自定义）"],
    ["^pacing (.*)$", "节流 $1"],
    ["^(\\d+)% ok over (\\d+) req$", "$1% 成功 / $2 次请求"],
    ["^~(\\d+)ms$", "~$1 毫秒"],
    ["^via (.+)$", "经由 $1"],
    ["^key (.+)$", "密钥 $1"],
    ["^\\+(\\d+) more$", "+$1 个"],
    ["^(\\d+) at a time$", "同时 $1 个"],
    ["^judge: (.+)$", "评判：$1"],
    ["^· joined (.+)$", "· 注册于 $1"],
    ["^Add credit — (.+)$", "充值 — $1"],
    ["^Manage — (.+)$", "管理 — $1"],
    ["^Edit (.+)$", "编辑 $1"],
    ["^Edit @(.+)$", "编辑 @$1"],
    ["^Usage · (.+)$", "用量 · $1"],
    ["^to (.+)\\.$", "至 $1。"],
    ["^Requests, tokens and spend · (.+)$", "请求、token 与花费 · $1"],
    ["^At your current burn of (.+)/day, (.+) is about a week\\.$", "按你当前每天 $1 的消耗，$2 约为一周。"],
    ["^sticky (\\d+)$", "粘性 $1"],
    ["^(\\d+) requests?$", "$1 次请求"],
    ["^(\\d+) combos?$", "$1 个组合"],
    ["^(\\d+) connections?$", "$1 个连接"],
    ["^(\\d+) accounts?$", "$1 个账户"],
    ["^(\\d+) API keys?$", "$1 个 API 密钥"],
    ["^(\\d+) keys?$", "$1 个密钥"],
    ["^Copy this id: @(\\S+)$", "复制此 ID：@$1"],
    ["^@(\\S+) published.$", "@$1 已发布。"],
    ["^Created @(\\S+).$", "已创建 @$1。"],
    ["^Renamed to @(\\S+).$", "已重命名为 @$1。"],
    ["^Works — (\\S+) replied in (\\d+)ms.$", "可用 — $1 在 $2ms 内响应。"],
    ["^(\\S+) replied in (\\d+)ms.$", "$1 在 $2ms 内响应。"],
    ["^Found (\\d+) models.$", "找到 $1 个模型。"],
    ["^Removed (\\d+) entries.$", "已删除 $1 条记录。"],
    ["^New balance: (\\S+)$", "新余额：$1"],
    ["^Sent to (\\d+) of (\\d+)( \\(\\d+ failed\\))?.$", "已发送给 $1 / $2 位用户$3。"],
    ["^(\\$[\\d.]+) added to your balance.$", "已向你的余额增加 $1。"],
    ["^Balance (\\S+) · joined (\\S+)$", "余额 $1 · 注册于 $2"],
    ["^Requests \\((\\d+)\\)$", "申请（$1）"],
    ["^@(\\S+)$", "@$1"],
    ["^e-?mail (.+)$", "邮件 $1"],
    ["^Sent by (.+)$", "由 $1 发送"],
    ["^(\\d+)Ms$", "$1 毫秒"],
    ["^HTTP (\\d+) · model (.+)$", "HTTP $1 · 模型 $2"],
    ["^HTTP (\\d+)$", "HTTP $1"],
    // Free-token allowance: landing banner + Models-tab budget banner.
    ["^(\\S+) free tokens a day$", "每天 $1 免费 Token"],
    ["^(\\S+) free tokens a month$", "每月 $1 免费 Token"],
    ["^(\\S+) free tokens for life$", "$1 免费 Token（永久）"],
    ["^Free models share one budget: (\\S+) tokens a day$", "免费模型共用一个额度：每天 $1 Token"],
    ["^Free models share one budget: (\\S+) tokens a month$", "免费模型共用一个额度：每月 $1 Token"],
    ["^Free models share one budget: (\\S+) tokens in total$", "免费模型共用一个额度：共 $1 Token"],
    ["^(\\S+) used · budget used up$", "已用 $1 · 额度已用完"],
    ["^(\\S+) used · (\\S+) left$", "已用 $1 · 剩余 $2"],
    ["^(\\S+) — (\\S+)$", null]
  ];

  // ── Vietnamese dictionary (built up in Object.assign blocks below) ───────
  var STRINGS_VI = {};
  var PATTERNS_VI = [
    ["^Add note — (.+)$", "Thêm ghi chú — $1"],
    ["^Edit note — (.+)$", "Sửa ghi chú — $1"],
    ["^Top up (\\S+) → get (\\S+) in credit$", "Nạp $1 → nhận $2 tín dụng"],
    ["^Each completed survey or offer pays into your (.+)\\.$", "Mỗi khảo sát hoặc nhiệm vụ hoàn thành sẽ cộng vào $1 của bạn."],
    ["^Daily limit · (.+)$", "Giới hạn mỗi ngày · $1"],
    ["^(\\S+) failed$", "$1 lỗi"],
    ["^(\\S+) all-time · (\\S+) requests$", "tổng cộng $1 · $2 yêu cầu"],
    ["^~?(\\d+) days$", "~$1 ngày"],
    ["^~(\\d+) days$", "~$1 ngày"],
    ["^(\\$[\\d.,]+)/day$", "$1/ngày"],
    ["^Last 30 days$", "30 ngày qua"],
    ["^Last 30 days · (\\S+) failed$", "30 ngày qua · $1 lỗi"],
    ["^Your current burn of (\\$[\\d.,]+)/day, (\\$[\\d.,]+) is about a week.$", ""],
    ["^Showing (\\S+)–(\\S+) of (\\S+) requests$", "Hiển thị $1–$2 trong $3 yêu cầu"],
    ["^([\\d.,]+) in$", "input $1"],
    ["^([\\d.,]+) out$", "output $1"],
    ["^([\\d.,]+) in · ([\\d.,]+) out$", "input $1 · output $2"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cache read$", "input $1 · output $2 · $3 đọc bộ đệm"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cache write$", "input $1 · output $2 · $3 ghi bộ đệm"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cache read · ([\\d.,]+) cache write$", "input $1 · output $2 · $3 đọc bộ đệm · $4 ghi bộ đệm"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cached$", "input $1 · output $2 · $3 đệm"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) cached · ([\\d.,]+) written$", "input $1 · output $2 · $3 đệm · $4 ghi"],
    ["^([\\d.,]+) in · ([\\d.,]+) out · ([\\d.,]+) written$", "input $1 · output $2 · $3 ghi"],
    ["^Cache saved (\\S+) · (\\d+)% off$", "Bộ đệm tiết kiệm $1 · giảm $2%"],
    ["^(\\S+) credited back$", "đã hoàn lại $1"],
    ["^\\+(\\S+) (friend|friends) joined$", "$1 bạn đã tham gia"],
    ["^(\\d+) friends? joined$", "$1 bạn đã tham gia"],
    ["^Just now$", "Vừa xong"],
    ["^(\\d+)m ago$", "$1 phút trước"],
    ["^(\\d+)h ago$", "$1 giờ trước"],
    ["^(\\S+) over 30 days$", "$1 trong 30 ngày"],
    ["^(\\S+) in grants and welcome credit$", "$1 từ tín dụng tặng và chào mừng"],
    ["^(\\S+) added to your balance.$", "Đã cộng $1 vào số dư của bạn."],
    ["^Paid models · (\\S+) credited back$", "Mô hình trả phí · đã hoàn lại $1"],
    ["^Every account starts", null],
    ["^Balance (\\S+) — view wallet$", "Số dư $1 — xem ví"],
    ["^Copy this id: (\\S+)$", "Sao chép ID này: $1"],
    ["^Copied (.+)$", "Đã sao chép $1"],
    ["^Continue with (.+)$", "Tiếp tục với $1"],
    ["^Theme: (\\w+) — click for the next one$", "Giao diện: $1 — nhấp để đổi"],
    ["^(\\d+) tokens$", "$1 token"],
    ["^(\\S+) of (\\S+) enabled$", "đã bật $1 / $2"],
    ["^(\\d+) of (\\d+) models$", "$1 / $2 mô hình"],
    ["^(\\d+) models?$", "$1 mô hình"],
    ["^‹ All providers$", "‹ Mọi nhà cung cấp"],
    ["^(\\d+) connections? · (\\d+) accounts? · (\\d+) API keys?$", "$1 kết nối · $2 tài khoản · $3 khóa API"],
    ["^(\\d+) connections? · (\\d+) accounts?$", "$1 kết nối · $2 tài khoản"],
    ["^(\\d+) connections? · (\\d+) API keys?$", "$1 kết nối · $2 khóa API"],
    ["^weight ([\\d.]+) · priority (\\d+)$", "trọng số $1 · ưu tiên $2"],
    ["^pacing (.*) \\(custom\\)$", "giãn cách $1 (tùy chỉnh)"],
    ["^pacing (.*)$", "giãn cách $1"],
    ["^(\\d+)% ok over (\\d+) req$", "$1% thành công / $2 yêu cầu"],
    ["^~(\\d+)ms$", "~$1ms"],
    ["^via (.+)$", "qua $1"],
    ["^key (.+)$", "khóa $1"],
    ["^\\+(\\d+) more$", "+$1 nữa"],
    ["^(\\d+) at a time$", "$1 cùng lúc"],
    ["^judge: (.+)$", "trọng tài: $1"],
    ["^· joined (.+)$", "· tham gia $1"],
    ["^Add credit — (.+)$", "Nạp tín dụng — $1"],
    ["^Manage — (.+)$", "Quản lý — $1"],
    ["^Edit (.+)$", "Sửa $1"],
    ["^Edit @(.+)$", "Sửa @$1"],
    ["^Usage · (.+)$", "Mức dùng · $1"],
    ["^to (.+)\\.$", "tới $1."],
    ["^Requests, tokens and spend · (.+)$", "Yêu cầu, token và chi tiêu · $1"],
    ["^At your current burn of (.+)/day, (.+) is about a week\\.$", "Với tốc độ tiêu $1/ngày hiện tại, $2 là khoảng một tuần."],
    ["^sticky (\\d+)$", "dính $1"],
    ["^(\\d+) requests?$", "$1 yêu cầu"],
    ["^(\\d+) combos?$", "$1 tổ hợp"],
    ["^(\\d+) connections?$", "$1 kết nối"],
    ["^(\\d+) accounts?$", "$1 tài khoản"],
    ["^(\\d+) API keys?$", "$1 khóa API"],
    ["^(\\d+) keys?$", "$1 khóa"],
    ["^Copy this id: @(\\S+)$", "Sao chép ID này: @$1"],
    ["^@(\\S+) published.$", "Đã phát hành @$1."],
    ["^Created @(\\S+).$", "Đã tạo @$1."],
    ["^Renamed to @(\\S+).$", "Đã đổi tên thành @$1."],
    ["^Works — (\\S+) replied in (\\d+)ms.$", "Chạy được — $1 phản hồi trong $2ms."],
    ["^(\\S+) replied in (\\d+)ms.$", "$1 phản hồi trong $2ms."],
    ["^Found (\\d+) models.$", "Tìm thấy $1 mô hình."],
    ["^Removed (\\d+) entries.$", "Đã xóa $1 mục."],
    ["^New balance: (\\S+)$", "Số dư mới: $1"],
    ["^Sent to (\\d+) of (\\d+)( \\(\\d+ failed\\))?.$", "Đã gửi tới $1 / $2$3."],
    ["^(\\$[\\d.]+) added to your balance.$", "Đã cộng $1 vào số dư của bạn."],
    ["^Balance (\\S+) · joined (\\S+)$", "Số dư $1 · tham gia $2"],
    ["^Requests \\((\\d+)\\)$", "Yêu cầu ($1)"],
    ["^@(\\S+)$", "@$1"],
    ["^e-?mail (.+)$", "email $1"],
    ["^Sent by (.+)$", "Gửi bởi $1"],
    ["^(\\d+)Ms$", "$1ms"],
    ["^HTTP (\\d+) · model (.+)$", "HTTP $1 · mô hình $2"],
    ["^HTTP (\\d+)$", "HTTP $1"],
    // Free-token allowance: landing banner + Models-tab budget banner.
    ["^(\\S+) free tokens a day$", "$1 token miễn phí mỗi ngày"],
    ["^(\\S+) free tokens a month$", "$1 token miễn phí mỗi tháng"],
    ["^(\\S+) free tokens for life$", "$1 token miễn phí trọn đời"],
    ["^Free models share one budget: (\\S+) tokens a day$", "Mô hình miễn phí dùng chung một hạn mức: $1 token mỗi ngày"],
    ["^Free models share one budget: (\\S+) tokens a month$", "Mô hình miễn phí dùng chung một hạn mức: $1 token mỗi tháng"],
    ["^Free models share one budget: (\\S+) tokens in total$", "Mô hình miễn phí dùng chung một hạn mức: tổng $1 token"],
    ["^(\\S+) used · budget used up$", "đã dùng $1 · hết hạn mức"],
    ["^(\\S+) used · (\\S+) left$", "đã dùng $1 · còn $2"],
    ["^(\\S+) — (\\S+)$", null],
  ];

  // ── Vietnamese — chrome / shared ─────────────────────────────────────────
  Object.assign(STRINGS_VI, {
    "Switch colour theme": "Đổi giao diện màu",
    "Switch to Chinese": "Chuyển sang tiếng Trung",
    "Switch to English": "Chuyển sang tiếng Anh",
    "Overview": "Tổng quan",
    "Build": "Xây dựng",
    "API keys": "Khóa API",
    "API key": "Khóa API",
    "Models": "Mô hình",
    "Playground": "Sân thử",
    "Billing": "Thanh toán",
    "Usage": "Mức dùng",
    "Wallet": "Ví",
    "Referral": "Giới thiệu",
    "Earn tokens": "Kiếm token",
    "Earn free tokens": "Kiếm token miễn phí",
    "Open tasks": "Mở nhiệm vụ",
    "Available providers": "Nhà cung cấp khả dụng",
    "Open": "Mở",
    "No providers are available right now.": "Hiện chưa có nhà cung cấp nào khả dụng.",
    "No tasks yet. Open a provider below to start earning.": "Chưa có nhiệm vụ. Mở một nhà cung cấp bên dưới để bắt đầu kiếm.",
    "Your task history": "Lịch sử nhiệm vụ",
    "Earned": "Đã nhận",
    "In progress": "Đang xử lý",
    "Not completed": "Chưa hoàn tất",
    "Screened": "Bị loại",
    "Reversed": "Đã hoàn trả",
    "Complete tasks, earn tokens": "Làm nhiệm vụ, nhận token",
    "Complete surveys and offers to earn free-model tokens — no payment needed.":
      "Hoàn thành khảo sát và nhiệm vụ để nhận token miễn phí — không cần nạp tiền.",
    "No tasks yet. Open the wall to start earning.": "Chưa có nhiệm vụ. Mở trang nhiệm vụ để bắt đầu.",
    "Not available": "Không khả dụng",
    "Earning tokens by completing tasks is not enabled on this gateway.":
      "Cổng này chưa bật tính năng kiếm token bằng nhiệm vụ.",
    "Complete short surveys and offers — no payment needed.": "Hoàn thành khảo sát và nhiệm vụ ngắn — không cần nạp tiền.",
    "Complete short surveys and offers to top up your free-model allowance — no card, no payment.":
      "Hoàn thành khảo sát và nhiệm vụ ngắn để tăng hạn mức token miễn phí — không cần thẻ, không cần nạp tiền.",
    "Start earning": "Bắt đầu kiếm",
    "Account": "Tài khoản",
    "Settings": "Cài đặt",
    "Credit": "Số dư",
    "Sign out": "Đăng xuất",
    "Sign in": "Đăng nhập",
    "Sign up": "Đăng ký",
    "Get started": "Bắt đầu",
    "Docs": "Tài liệu",
    "Source": "Mã nguồn",
    "Source on GitHub": "Mã nguồn trên GitHub",
    "Terms": "Điều khoản",
    "Privacy": "Quyền riêng tư",
    "Pricing": "Bảng giá",
    "How it works": "Cách hoạt động",
    "Loading…": "Đang tải…",
    "Save": "Lưu",
    "Cancel": "Hủy",
    "Close": "Đóng",
    "Confirm": "Xác nhận",
    "Delete": "Xóa",
    "Edit": "Sửa",
    "Test": "Kiểm tra",
    "Testing…": "Đang kiểm tra…",
    "Refresh": "Làm mới",
    "Create key": "Tạo khóa",
    "Copy": "Sao chép",
    "Copy key": "Sao chép khóa",
    "Done": "Xong",
    "Enable": "Bật",
    "Disable": "Tắt",
    "Enabled": "Đã bật",
    "Disabled": "Đã tắt",
    "Save changes": "Lưu thay đổi",
    "Save profile": "Lưu hồ sơ",
    "Save alert": "Lưu cảnh báo",
    "Nothing changed.": "Không có thay đổi nào.",
    "Something went wrong": "Đã xảy ra lỗi",
    "Remove from the combo": "Xóa khỏi tổ hợp",
    "Move up": "Di chuyển lên",
    "Move down": "Di chuyển xuống",
    "Nothing selected yet.": "Chưa chọn mục nào.",
    "Nothing to choose from yet.": "Chưa có gì để chọn.",
    "Filter…": "Lọc…",
    "Close dialog": "Đóng hộp thoại",
    "Network": "Mạng",
    "network": "mạng",
    "On": "Bật",
    "Off": "Tắt",
    "Free": "Miễn phí",
    "free": "miễn phí",
    "paid": "trả phí",
    "Paid": "Đã trả",
    "Pending": "Chờ xử lý",
    "Approved": "Đã duyệt",
    "Declined": "Bị từ chối",
    "Rejected": "Bị từ chối",
    "Failed": "Thất bại",
    "Failing": "Đang lỗi",
    "Healthy": "Bình thường",
    "Degraded": "Suy giảm",
    "Idle": "Nhàn rỗi",
    "Unused": "Chưa dùng",
    "Unavailable": "Không khả dụng",
    "Ready": "Sẵn sàng",
    "Refunded": "Đã hoàn tiền",
    "Cancelled": "Đã hủy",
    "Not completed": "Chưa hoàn tất",
    "Awaiting payment": "Chờ thanh toán",
    "Active": "Hoạt động",
    "Expired": "Đã hết hạn",
    "Working": "Hoạt động tốt",
    "Untested": "Chưa kiểm tra",
    "disabled": "đã tắt",
    "hidden": "ẩn",
    "admin": "quản trị",
    "test": "thử",
    "Live": "Trực tiếp",
    "Not configured": "Chưa cấu hình",
    "Test mode": "Chế độ thử",
    "Started": "Đã bắt đầu",

    // ── Landing (portal) ──
    "Live gateway ·": "Cổng trực tuyến ·",
    "models online": "mô hình trực tuyến",
    "One endpoint,": "Một điểm cuối,",
    "every model.": "mọi mô hình.",
    "Point your OpenAI or Anthropic client at a single URL and route to any model behind it. Automatic failover, per-token billing, and one key to rotate — not forty.":
      "Trỏ ứng dụng OpenAI hoặc Anthropic của bạn vào một URL duy nhất và định tuyến tới mọi mô hình phía sau. Tự động chuyển đổi dự phòng, tính phí theo token, và một khóa để luân chuyển — không phải bốn mươi.",
    "OpenAI, Anthropic & Responses compatible": "Tương thích OpenAI, Anthropic & Responses",
    "No card required to start": "Không cần thẻ để bắt đầu",
    "Cancel by deleting your key": "Hủy bằng cách xóa khóa của bạn",
    "one call, any provider": "một lệnh gọi, mọi nhà cung cấp",
    "your app": "ứng dụng của bạn",
    "Spend today": "Chi tiêu hôm nay",
    "Models published": "Mô hình đã phát hành",
    "Paid models": "Mô hình trả phí",
    "Paid model": "Mô hình trả phí",
    "Free models": "Mô hình miễn phí",
    "Free model": "Mô hình miễn phí",
    "API surfaces": "Bề mặt API",
    "Three lines to production": "Ba dòng để lên production",
    "No SDK to learn, no proxy to run, no provider keys in your app.":
      "Không cần học SDK, không cần chạy proxy, không đặt khóa nhà cung cấp trong ứng dụng.",
    "Create a key": "Tạo khóa",
    "Sign up and mint a key. Attach the models it may reach, or leave it open to everything published.":
      "Đăng ký và tạo khóa. Gắn các mô hình mà khóa được phép dùng, hoặc để mở cho mọi mô hình đã phát hành.",
    "Point your client": "Trỏ ứng dụng của bạn",
    "Change one URL. Existing OpenAI and Anthropic SDKs work unchanged — just swap the base URL and key.":
      "Đổi một URL. SDK OpenAI và Anthropic hiện có vẫn chạy nguyên — chỉ cần thay base URL và khóa.",
    "Ship and watch": "Phát hành và theo dõi",
    "Failover, retries and per-token accounting happen at the gateway. Watch spend and latency in the portal.":
      "Chuyển đổi dự phòng, thử lại và tính toán theo token đều diễn ra tại cổng. Theo dõi chi tiêu và độ trễ trong cổng thông tin.",
    "Before": "Trước",
    "After": "Sau",
    "Every provider, one catalogue": "Mọi nhà cung cấp, một danh mục",
    "Combos route across the providers below with failover, so one dead endpoint never becomes your outage.":
      "Tổ hợp định tuyến qua các nhà cung cấp bên dưới với chuyển đổi dự phòng, nên một điểm cuối chết không bao giờ thành sự cố của bạn.",
    "Built for the parts that hurt": "Xây cho những chỗ đau đầu",
    "The gateway handles the failure modes, the metering and the keys.":
      "Cổng xử lý các chế độ lỗi, việc đo lường và các khóa.",
    "Bring any client": "Dùng bất kỳ ứng dụng nào",
    "OpenAI Chat Completions, the Responses API, and Anthropic Messages all land on the same gateway. No SDK changes.":
      "OpenAI Chat Completions, Responses API và Anthropic Messages đều đổ về cùng một cổng. Không cần đổi SDK.",
    "Routing that fails over": "Định tuyến có chuyển đổi dự phòng",
    "Bundle models into a combo with fallback, round-robin, weighted or fusion strategies. A failing endpoint is skipped, not surfaced.":
      "Gộp các mô hình thành tổ hợp với chiến lược dự phòng, luân phiên, có trọng số hoặc hợp nhất. Điểm cuối lỗi sẽ bị bỏ qua chứ không hiện ra cho bạn.",
    "Metered per token": "Đo theo token",
    "A credit wallet priced per model, with spend, tokens and latency logged per request and per key.":
      "Ví tín dụng định giá theo từng mô hình, ghi lại chi tiêu, token và độ trễ theo mỗi yêu cầu và mỗi khóa.",
    "Keys you control": "Khóa do bạn kiểm soát",
    "Scope a key to specific models, set request and token caps, rotate it in one click, and see what each key spent.":
      "Giới hạn khóa cho những mô hình cụ thể, đặt hạn mức yêu cầu và token, luân chuyển bằng một cú nhấp, và xem mỗi khóa đã chi bao nhiêu.",
    "Prompt caching preserved": "Giữ nguyên bộ đệm prompt",
    "Cache breakpoints survive the hop, and cached tokens are billed at their own rate — a cache read costs a fraction of fresh input — so the saving is visible on every request.":
      "Các điểm ngắt bộ đệm được giữ qua chặng trung gian, và token đã đệm được tính giá riêng — một lần đọc bộ đệm chỉ tốn một phần nhỏ so với input mới — nên khoản tiết kiệm hiện rõ trên mỗi yêu cầu.",
    "Usage you can audit": "Mức dùng có thể kiểm toán",
    "Filter the request log by model, key and outcome, then export the whole filtered history as CSV for your own books.":
      "Lọc nhật ký yêu cầu theo mô hình, khóa và kết quả, rồi xuất toàn bộ lịch sử đã lọc ra CSV để lưu sổ của bạn.",
    "Pay for tokens, nothing else": "Chỉ trả tiền cho token, không gì khác",
    "No subscription, no per-seat fee, no minimum. Prices are per million tokens and shown up front.":
      "Không thuê bao, không phí theo người dùng, không mức tối thiểu. Giá tính theo triệu token và hiển thị rõ ngay từ đầu.",
    "Every account starts with welcome credit. Run out and paid models pause — free models keep working, and nothing is charged without a balance.":
      "Mỗi tài khoản bắt đầu với tín dụng chào mừng. Dùng hết thì mô hình trả phí tạm dừng — mô hình miễn phí vẫn chạy, và không có khoản phí nào khi số dư bằng không.",
    "Questions": "Câu hỏi",
    "Do I need to change my code?": "Tôi có cần đổi mã không?",
    "Usually one line. Set the base URL to your gateway and use a": "Thường chỉ một dòng. Đặt base URL về cổng của bạn và dùng một",
    "key. OpenAI and Anthropic SDKs work as they are; if you call the REST API directly, the request shape is unchanged.":
      "khóa. SDK OpenAI và Anthropic dùng nguyên như cũ; nếu bạn gọi thẳng REST API, cấu trúc yêu cầu không đổi.",
    "What happens when a provider goes down?": "Điều gì xảy ra khi một nhà cung cấp sập?",
    "A combo lists several models. If one fails, the request is retried against the next before your client ever sees an error, and the failed endpoint is cooled down rather than retried into the ground.":
      "Một tổ hợp liệt kê nhiều mô hình. Nếu một cái lỗi, yêu cầu được thử lại với cái kế tiếp trước khi ứng dụng của bạn thấy lỗi, và điểm cuối lỗi bị tạm nghỉ thay vì thử lại đến cùng.",
    "How is usage billed?": "Mức dùng được tính phí thế nào?",
    "Per token, at the price shown for each model — input and output priced separately. Spend is written to your ledger per request, and the portal shows it by model, by key and by day.":
      "Theo token, với giá hiển thị cho từng mô hình — input và output tính riêng. Chi tiêu được ghi vào sổ theo mỗi yêu cầu, và cổng thông tin hiển thị theo mô hình, theo khóa và theo ngày.",
    "Can I limit what a key reaches?": "Tôi có thể giới hạn phạm vi của khóa không?",
    "Yes. Scope a key to specific models and set request or token caps. Each key's spend is tracked separately, so a runaway script is identifiable from the portal.":
      "Có. Giới hạn khóa cho những mô hình cụ thể và đặt hạn mức yêu cầu hoặc token. Chi tiêu mỗi khóa được theo dõi riêng, nên một script chạy loạn có thể nhận ra từ cổng thông tin.",
    "Is my prompt data stored?": "Dữ liệu prompt của tôi có được lưu không?",
    "Requests are logged as metadata — model, tokens, status, latency, cost. Prompt and completion text is not retained. See the":
      "Yêu cầu được ghi dưới dạng siêu dữ liệu — mô hình, token, trạng thái, độ trễ, chi phí. Nội dung prompt và câu trả lời không được lưu. Xem",
    "privacy policy": "chính sách quyền riêng tư",
    "What if I need more credit?": "Nếu tôi cần thêm tín dụng thì sao?",
    "Request a top-up from the Wallet tab. The operator reviews it and your balance is credited; you can also set a low-balance email alert so it never runs dry unannounced.":
      "Yêu cầu nạp tiền từ tab Ví. Người vận hành sẽ duyệt và cộng vào số dư của bạn; bạn cũng có thể đặt cảnh báo email khi số dư thấp để không bao giờ cạn mà không biết.",
    "Credit is prepaid and non-refundable, including unspent balance. This gateway is a personal project, not a company — see the":
      "Tín dụng là trả trước và không hoàn lại, kể cả số dư chưa dùng. Cổng này là một dự án cá nhân, không phải công ty — xem",
    "Is this a company?": "Đây có phải là một công ty không?",
    "No. lbrouter is run by one individual as a personal project — no staff, no support desk, no service-level commitment. It is offered as-is because it is useful, not as a business. Questions go to":
      "Không. lbrouter do một cá nhân vận hành như một dự án cá nhân — không nhân viên, không bộ phận hỗ trợ, không cam kết mức dịch vụ. Nó được cung cấp nguyên trạng vì hữu ích, không như một doanh nghiệp. Thắc mắc gửi tới",
    "Can I get a refund?": "Tôi có được hoàn tiền không?",
    "No. Credit is prepaid and non-refundable, including an unspent balance and any credit left when an account is closed. Full detail is in the":
      "Không. Tín dụng là trả trước và không hoàn lại, kể cả số dư chưa dùng và mọi tín dụng còn lại khi đóng tài khoản. Chi tiết đầy đủ ở",
    "Contact": "Liên hệ",
    "is a personal project run by one individual — not a company.":
      "là một dự án cá nhân do một người vận hành — không phải công ty.",
    "Credit is prepaid and non-refundable.": "Tín dụng là trả trước và không hoàn lại.",
    "Contact:": "Liên hệ:",
    "Start routing in a minute.": "Bắt đầu định tuyến trong một phút.",
    "Create an account, mint a key, change one URL.": "Tạo tài khoản, tạo khóa, đổi một URL.",
    "Create free account": "Tạo tài khoản miễn phí",

    // ── Auth ──
    "← Back to home": "← Về trang chủ",
    "Welcome back": "Chào mừng trở lại",
    "Sign in to manage your keys and credit.": "Đăng nhập để quản lý khóa và số dư của bạn.",
    "or with email": "hoặc bằng email",
    "Name": "Tên",
    "Email": "Email",
    "Password": "Mật khẩu",
    "Remember me": "Ghi nhớ tôi",
    "Forgot password?": "Quên mật khẩu?",
    "🎁 You were invited — sign up to claim your bonus credit.":
      "🎁 Bạn được mời — đăng ký để nhận tín dụng thưởng.",
    "New here?": "Lần đầu tới đây?",
    "Already have an account?": "Đã có tài khoản?",
    "Create an account": "Tạo tài khoản",
    "Create your account": "Tạo tài khoản của bạn",
    "Start routing to every model with one key.": "Bắt đầu định tuyến tới mọi mô hình chỉ với một khóa.",
    "Create account": "Tạo tài khoản",
    "I agree to the Terms of Service and Privacy Policy.": "Tôi đồng ý với Điều khoản dịch vụ và Chính sách bảo mật.",
    "Please agree to the Terms of Service and Privacy Policy to create an account.":
      "Vui lòng đồng ý với Điều khoản dịch vụ và Chính sách bảo mật để tạo tài khoản.",
    "One endpoint, every model": "Một điểm cuối, mọi mô hình",
    "Point your OpenAI or Anthropic client at lbrouter, pick a model combo, and pay only for what you route.":
      "Trỏ ứng dụng OpenAI hoặc Anthropic của bạn vào lbrouter, chọn một tổ hợp mô hình, và chỉ trả cho những gì bạn định tuyến.",
    "Continue with Google": "Tiếp tục với Google",
    "Continue with Github": "Tiếp tục với GitHub",
    "Continue with GitHub": "Tiếp tục với GitHub",
  });

  // ── Vietnamese — portal body ─────────────────────────────────────────────
  Object.assign(STRINGS_VI, {
    // Overview
    "Account overview": "Tổng quan tài khoản",
    "Balance, usage over the last 24 hours, and where to go next.":
      "Số dư, mức dùng trong 24 giờ qua, và nên làm gì tiếp theo.",
    "Credit balance": "Số dư tín dụng",
    "Empty": "Đã cạn",
    "Low — top up soon": "Thấp — sắp nạp thêm",
    "Burn rate ·": "Tốc độ tiêu ·",
    "Runway ·": "Dùng được ·",
    "Add funds": "Nạp tiền",
    "Requests": "Yêu cầu",
    "Tokens": "Token",
    "Spend": "Chi tiêu",
    "Recent activity": "Hoạt động gần đây",
    "View all": "Xem tất cả",
    "When": "Thời gian",
    "Model": "Mô hình",
    "Status": "Trạng thái",
    "No requests yet": "Chưa có yêu cầu",
    "Your first call will appear here. The example below is ready to paste.":
      "Lệnh gọi đầu tiên của bạn sẽ xuất hiện ở đây. Ví dụ bên dưới sẵn sàng để dán.",
    "First request": "Yêu cầu đầu tiên",
    "First request — create a key to begin": "Yêu cầu đầu tiên — tạo một khóa để bắt đầu",
    "Create an API key": "Tạo khóa API",

    // API keys
    "Keys authenticate your clients. Each carries the models attached to it, and its secret is displayed once, at creation.":
      "Khóa xác thực ứng dụng của bạn. Mỗi khóa mang các mô hình được gắn vào nó, và secret chỉ hiển thị một lần, khi tạo.",
    "No keys yet": "Chưa có khóa",
    "Create a key, attach a model, and start routing.": "Tạo khóa, gắn mô hình, và bắt đầu định tuyến.",
    "All public models": "Mọi mô hình công khai",
    "Rotate": "Luân chuyển",
    "Last used": "Dùng lần cuối",
    "Last 30 days": "30 ngày qua",
    "never": "chưa bao giờ",
    "Name the key and pick which models it may call. Leave everything unchecked to allow every public model.":
      "Đặt tên khóa và chọn những mô hình nó được gọi. Để trống tất cả để cho phép mọi mô hình công khai.",
    "Label": "Nhãn",
    "Unchecked = all public models.": "Không chọn = mọi mô hình công khai.",
    "Key created": "Đã tạo khóa",
    "This is the only time the secret is shown. Store it in your secret manager before closing.":
      "Đây là lần duy nhất secret được hiển thị. Lưu nó vào trình quản lý secret trước khi đóng.",
    "Key copied to clipboard.": "Đã sao chép khóa vào clipboard.",
    "Attach models": "Gắn mô hình",
    "The key can call any model checked here. Leave all unchecked to allow every public model.":
      "Khóa có thể gọi mọi mô hình được chọn ở đây. Để trống tất cả để cho phép mọi mô hình công khai.",
    "Model access updated.": "Đã cập nhật quyền truy cập mô hình.",
    "Rotate this key?": "Luân chuyển khóa này?",
    "The old secret stops working immediately. You'll get a new one to copy.":
      "Secret cũ ngừng hoạt động ngay lập tức. Bạn sẽ nhận một khóa mới để sao chép.",
    "Delete this key?": "Xóa khóa này?",
    "Any app using it will stop working. This can't be undone.":
      "Mọi ứng dụng dùng nó sẽ ngừng hoạt động. Không thể hoàn tác.",
    "Key deleted. Requests using it will now fail.": "Đã xóa khóa. Các yêu cầu dùng nó giờ sẽ thất bại.",
    "No request through this key yet.": "Chưa có yêu cầu nào qua khóa này.",
    "Failures": "Số lỗi",
    "Latency": "Độ trễ",
    "Shared IPs": "IP dùng chung",
    "Requests per minute (this combo)": "Số yêu cầu mỗi phút (tổ hợp này)",
    "Tokens per minute (this combo)": "Số token mỗi phút (tổ hợp này)",
    "Per API key. 0 means no combo-specific cap — the platform's default requests-per-minute (Settings → User portal) applies.": "Tính theo từng API key. 0 là không giới hạn riêng cho tổ hợp — sẽ áp dụng mức mặc định của nền tảng (Cài đặt → Cổng người dùng).",
    "Across all callers of this combo. 0 means unlimited. Counted from the request's estimated prompt size.": "Tính gộp mọi người gọi tổ hợp này. 0 là không giới hạn. Dựa trên độ dài prompt ước tính của yêu cầu.",

    "Proxy / VPN IPs": "IP proxy / VPN",
    "No two accounts share a real address in this window": "Không có hai tài khoản nào dùng chung địa chỉ thật trong khoảng này",
    "No two accounts share an address in this window": "Không có hai tài khoản nào dùng chung địa chỉ trong khoảng này",
    "No models are published yet. Ask the admin to publish a combo.":
      "Chưa có mô hình nào được phát hành. Hãy nhờ quản trị viên phát hành một tổ hợp.",
    "No models are published yet.": "Chưa có mô hình nào được phát hành.",
    "My key": "Khóa của tôi",

    // Catalog (portal)
    "Shared models you can attach to an API key, with their prices and live health.":
      "Các mô hình chia sẻ bạn có thể gắn vào khóa API, kèm giá và tình trạng trực tiếp.",
    "No models published": "Chưa phát hành mô hình",
    "The operator has not shared any models yet. They will appear here as soon as they do.":
      "Người vận hành chưa chia sẻ mô hình nào. Chúng sẽ xuất hiện ở đây ngay khi có.",
    "Input": "Input",
    "Output": "Output",
    "No charge for this model": "Mô hình này không tính phí",
    "Free within your free-token budget — shared across all free models.": "Miễn phí trong hạn mức token miễn phí của bạn — dùng chung cho mọi mô hình miễn phí.",
    "Claim yours": "Nhận ngay",
    "Use any free model on the gateway, on the house. No card, no subscription — mint a key and start in a minute.": "Dùng mọi mô hình miễn phí trên gateway, chúng tôi bao. Không cần thẻ, không cần đăng ký — tạo khóa và bắt đầu trong một phút.",
    "You have used your free-token budget. Paid models still work if you have credit, or wait for it to reset.": "Bạn đã dùng hết hạn mức token miễn phí. Mô hình trả phí vẫn dùng được nếu còn số dư, hoặc chờ hạn mức được làm mới.",
    "All free models draw from this same allowance. Paid models are billed to your credit instead.": "Mọi mô hình miễn phí đều trừ vào cùng một hạn mức này. Mô hình trả phí được tính vào số dư của bạn.",
    "Model id": "ID mô hình",
    "Try it": "Thử ngay",
    "Best value": "Giá trị tốt nhất",
    "Copy the id to use in a request": "Sao chép ID để dùng trong yêu cầu",
    "Billing default — the operator has not set this cache price.":
      "Mặc định tính phí — người vận hành chưa đặt giá bộ đệm này.",
    "Cache read": "Đọc bộ đệm",
    "/ min": "/ phút",
    "Per API key": "Tính theo từng API key",
    "Across all callers of this model": "Tính gộp mọi người gọi mô hình này",
    "Cache write": "Ghi bộ đệm",
    "Copied": "Đã sao chép",
    "Copy this id:": "Sao chép ID này:",

    // Playground (portal)
    "Try a model without writing any code.": "Thử một mô hình mà không cần viết mã.",
    "The operator hasn't shared any models yet.": "Người vận hành chưa chia sẻ mô hình nào.",
    "Send a message through the gateway to any shared model — no code, no key to pick.":
      "Gửi tin nhắn qua cổng tới bất kỳ mô hình chia sẻ nào — không cần mã, không cần chọn khóa.",
    "Billed to your credit on a paid model · free models cost nothing.":
      "Trừ vào tín dụng với mô hình trả phí · mô hình miễn phí không tốn phí.",
    "Type a message below to try the model.": "Nhập tin nhắn bên dưới để thử mô hình.",
    "Say hello…": "Nói xin chào…",
    "Send": "Gửi",
    "This model is paid and your balance is empty — switch to a free model, or top up on the Wallet tab.":
      "Mô hình này trả phí và số dư của bạn đang cạn — hãy chuyển sang mô hình miễn phí, hoặc nạp thêm ở tab Ví.",
    "Request failed.": "Yêu cầu thất bại.",
    "(empty response)": "(phản hồi rỗng)",

    // Usage (portal)
    "Filters": "Bộ lọc",
    "Date range": "Khoảng thời gian",
    "24 hours": "24 giờ",
    "7 days": "7 ngày",
    "30 days": "30 ngày",
    "Custom": "Tùy chỉnh",
    "From": "Từ",
    "To": "Đến",
    "Key": "Khóa",
    "All models": "Mọi mô hình",
    "All keys": "Mọi khóa",
    "All": "Tất cả",
    "Successful": "Thành công",
    "Download CSV": "Tải CSV",
    "Spend by model": "Chi tiêu theo mô hình",
    "Spend by key": "Chi tiêu theo khóa",
    "Per day": "Theo ngày",
    "Request log": "Nhật ký yêu cầu",
    "No activity in this period. Widen the date range or clear the filters.":
      "Không có hoạt động trong khoảng này. Hãy mở rộng khoảng ngày hoặc xóa bộ lọc.",
    "No requests match these filters": "Không có yêu cầu nào khớp bộ lọc",
    "Previous": "Trước",
    "Next": "Tiếp",
    "Preparing…": "Đang chuẩn bị…",
    "Preparing your download.": "Đang chuẩn bị bản tải xuống của bạn.",
    "Paid models only": "Chỉ mô hình trả phí",
    "No activity in this period.": "Không có hoạt động trong khoảng này.",

    // Wallet (portal)
    "Balance, burn rate, and every credit movement.": "Số dư, tốc độ tiêu, và mọi biến động tín dụng.",
    "no billable activity": "không có hoạt động tính phí",
    "Your balance is at or below the": "Số dư của bạn đang ở hoặc dưới mức",
    "alert you set. Paid models will pause if it reaches zero; free models keep working.":
      "cảnh báo bạn đã đặt. Mô hình trả phí sẽ tạm dừng nếu về không; mô hình miễn phí vẫn chạy.",
    "Added": "Đã nạp",
    "Billed": "Đã trừ",
    "all-time": "tổng cộng",
    "in grants and welcome credit": "từ tín dụng tặng và chào mừng",
    "over 30 days": "trong 30 ngày",
    "Paid models ·": "Mô hình trả phí ·",
    "credited back": "đã hoàn lại",
    "Transactions": "Giao dịch",
    "Type": "Loại",
    "Note": "Ghi chú",
    "Amount": "Số tiền",
    "Balance": "Số dư",
    "Receipt": "Biên lai",
    "No transactions yet. Credit added to your account will appear here.":
      "Chưa có giao dịch. Tín dụng nạp vào tài khoản sẽ xuất hiện ở đây.",
    "Top-up": "Nạp tiền",
    "Deposit bonus": "Thưởng nạp tiền",
    "Adjustment": "Điều chỉnh",
    "Welcome credit": "Tín dụng chào mừng",
    "Date": "Ngày",
    "Reference": "Tham chiếu",
    "Balance after": "Số dư sau",
    "Transaction ID": "ID giao dịch",
    "no reference": "không tham chiếu",
    "Top-up requests": "Yêu cầu nạp tiền",
    "Send the operator a top-up request. Your balance is credited when they approve it, and you are emailed either way.":
      "Gửi người vận hành một yêu cầu nạp tiền. Số dư được cộng khi họ duyệt, và bạn sẽ nhận email dù kết quả thế nào.",
    "Quick amounts": "Số tiền nhanh",
    "Amount (USD)": "Số tiền (USD)",
    "Message (optional)": "Tin nhắn (tùy chọn)",
    "Anything the operator should know": "Bất cứ điều gì người vận hành cần biết",
    "Submit request": "Gửi yêu cầu",
    "Request submitted — you will be emailed once it is reviewed.":
      "Đã gửi yêu cầu — bạn sẽ nhận email sau khi được xem xét.",
    "Enter an amount greater than zero.": "Nhập số tiền lớn hơn không.",
    "Online payments": "Thanh toán trực tuyến",
    "Card (Waffo)": "Thẻ (Waffo)",
    "Card (Stripe)": "Thẻ (Stripe)",
    "PayPal": "PayPal",
    "Partly refunded": "Hoàn tiền một phần",
    "Credit to buy (USD)": "Tín dụng cần mua (USD)",
    "Pay with": "Thanh toán bằng",
    "Continue to payment": "Tiếp tục thanh toán",
    "Ask the operator for credit": "Nhờ người vận hành cấp tín dụng",
    "Can't pay online?": "Không thanh toán trực tuyến được?",
    "Any tax the provider adds is shown on its page; your wallet receives the full amount chosen.":
      "Mọi khoản thuế nhà cung cấp thêm vào đều hiển thị trên trang của họ; ví của bạn nhận đủ số tiền đã chọn.",
    "Pay online and the credit lands on your wallet as soon as the payment provider confirms it — usually within seconds.":
      "Thanh toán trực tuyến và tín dụng vào ví ngay khi nhà cung cấp thanh toán xác nhận — thường trong vài giây.",
    "Choose an amount and a payment method.": "Chọn số tiền và phương thức thanh toán.",
    "Could not start the payment.": "Không thể bắt đầu thanh toán.",
    "Payment cancelled — nothing was charged.": "Đã hủy thanh toán — không có khoản phí nào.",
    "Confirming your PayPal payment…": "Đang xác nhận thanh toán PayPal của bạn…",
    "Waiting for the payment provider to confirm…": "Đang chờ nhà cung cấp thanh toán xác nhận…",
    "The payment did not go through — nothing was charged.":
      "Thanh toán không thành công — không có khoản phí nào.",
    "Still waiting on the payment provider — the credit will appear here as soon as they confirm it.":
      "Vẫn đang chờ nhà cung cấp thanh toán — tín dụng sẽ xuất hiện ở đây ngay khi họ xác nhận.",

    // Settings (portal)
    "Account details, billing alerts, and sign-in security.":
      "Chi tiết tài khoản, cảnh báo thanh toán và bảo mật đăng nhập.",
    "Profile": "Hồ sơ",
    "Display name": "Tên hiển thị",
    "Your name": "Tên của bạn",
    "Contact the operator to change the address on this account.":
      "Liên hệ người vận hành để đổi địa chỉ email của tài khoản này.",
    "Account ID": "ID tài khoản",
    "Member since": "Thành viên từ",
    "Low-balance alert": "Cảnh báo số dư thấp",
    "We email you when your balance falls below this amount, once per dip.":
      "Chúng tôi gửi email cho bạn khi số dư xuống dưới mức này, mỗi lần xuống chỉ một lần.",
    "We email you when your balance falls below this amount, once per dip. Leave blank to turn the alert off.":
      "Chúng tôi gửi email cho bạn khi số dư xuống dưới mức này, mỗi lần xuống chỉ một lần. Để trống để tắt cảnh báo.",
    "Leave blank to turn the alert off.": "Để trống để tắt cảnh báo.",
    "Threshold (USD)": "Ngưỡng (USD)",
    "Sign-in": "Đăng nhập",
    "Your password is used to sign in to this portal. Rotating your API keys is separate, under API keys.":
      "Mật khẩu của bạn dùng để đăng nhập cổng này. Việc luân chuyển khóa API là riêng, trong mục Khóa API.",
    "You signed in with a social account. Setting a password also lets you sign in with your email address.":
      "Bạn đã đăng nhập bằng tài khoản mạng xã hội. Đặt mật khẩu cũng cho phép đăng nhập bằng địa chỉ email.",
    "Current password": "Mật khẩu hiện tại",
    "New password": "Mật khẩu mới",
    "Confirm new password": "Xác nhận mật khẩu mới",
    "At least 8 characters": "Ít nhất 8 ký tự",
    "Change password": "Đổi mật khẩu",
    "Set password": "Đặt mật khẩu",
    "Profile saved.": "Đã lưu hồ sơ.",
    "Alert saved.": "Đã lưu cảnh báo.",
    "Alert turned off.": "Đã tắt cảnh báo.",
    "Password updated.": "Đã cập nhật mật khẩu.",
    "Password must be at least 8 characters.": "Mật khẩu phải có ít nhất 8 ký tự.",
    "The passwords don't match.": "Mật khẩu không khớp.",
  });

  // ── Vietnamese — referral, modals, admin shell ──────────────────────────
  Object.assign(STRINGS_VI, {
    "The referral programme is not enabled on this gateway.":
      "Chương trình giới thiệu chưa được bật trên cổng này.",
    "Not available": "Không khả dụng",
    "Share your link. When someone signs up with it, both accounts are credited.":
      "Chia sẻ liên kết của bạn. Khi ai đó đăng ký bằng liên kết, cả hai tài khoản đều được cộng tín dụng.",
    "You've earned": "Bạn đã kiếm được",
    "friend": "bạn",
    "friends joined": "bạn đã tham gia",
    "Your invite link": "Liên kết mời của bạn",
    "Your friend gets": "Bạn của bạn nhận được",
    "and you get": "và bạn nhận được",
    "when they sign up.": "khi họ đăng ký.",
    "You get": "Bạn nhận được",
    "in credit for each friend who signs up.": "tín dụng cho mỗi bạn đăng ký.",
    "in credit when they sign up with your link.": "tín dụng khi họ đăng ký bằng liên kết của bạn.",
    "Copy link": "Sao chép liên kết",
    "Or share your code:": "Hoặc chia sẻ mã của bạn:",
    "Only genuine sign-ups count: a new account from an IP address you have already referred from is recorded but earns no credit.":
      "Chỉ đăng ký thật mới được tính: tài khoản mới từ địa chỉ IP mà bạn đã từng giới thiệu sẽ được ghi lại nhưng không được cộng tín dụng.",
    "Accounts you have referred": "Các tài khoản bạn đã giới thiệu",
    "Joined": "Tham gia",
    "Reward": "Thưởng",
    "No referrals yet. Share your link to get started.": "Chưa có lượt giới thiệu. Chia sẻ liên kết để bắt đầu.",
    "Invite link copied": "Đã sao chép liên kết mời",
    "not counted": "không được tính",

    // Modals / misc
    "We sent a code to": "Chúng tôi đã gửi mã tới",
    "Enter it to activate your account.": "Nhập mã để kích hoạt tài khoản.",
    "Confirm your email": "Xác nhận email của bạn",
    "Verification code": "Mã xác minh",
    "Resend code": "Gửi lại mã",
    "Verify": "Xác minh",
    "Enter the code from your email.": "Nhập mã từ email của bạn.",
    "A new code is on its way.": "Mã mới đang được gửi tới.",
    "Reset your password": "Đặt lại mật khẩu",
    "Enter your email and we'll send a reset code.": "Nhập email của bạn và chúng tôi sẽ gửi mã đặt lại.",
    "Send reset code": "Gửi mã đặt lại",
    "Enter your email.": "Nhập email của bạn.",
    "If that account exists, a reset code is on its way.":
      "Nếu tài khoản đó tồn tại, mã đặt lại đang được gửi tới.",
    "Set a new password": "Đặt mật khẩu mới",
    "Paste the code from your email and choose a new password.":
      "Dán mã từ email của bạn và chọn mật khẩu mới.",
    "Reset code": "Mã đặt lại",
    "code from email": "mã từ email",
    "Set password & sign in": "Đặt mật khẩu & đăng nhập",
    "Enter the reset code from your email.": "Nhập mã đặt lại từ email của bạn.",
    "Signed in": "Đã đăng nhập",

    // Error / state
    "Could not load this page": "Không thể tải trang này",
    "The request failed.": "Yêu cầu thất bại.",
    "Try again": "Thử lại",
    "No models published yet — check back soon.": "Chưa phát hành mô hình nào — hãy quay lại sau.",
    "/ M in": "/ triệu input",
    "/ M out": "/ triệu output",
    "per M in/out": "mỗi triệu input/output",

    // Admin dashboard — shell
    "Enter the admin password to continue.": "Nhập mật khẩu quản trị để tiếp tục.",
    "Admin password": "Mật khẩu quản trị",
    "Wrong password.": "Sai mật khẩu.",
    "Session expired — sign in again.": "Phiên đã hết hạn — đăng nhập lại.",
    "Reload everything": "Tải lại tất cả",
    "Connect an app": "Kết nối ứng dụng",
    "Connections": "Kết nối",
    "Combos": "Tổ hợp",
    "API Keys": "Khóa API",
    "Catalog": "Danh mục",
    "Users": "Người dùng",
    "Payments": "Thanh toán",
    "Proxies": "Proxy",
  });

  // ── Vietnamese — admin connections / add-key ────────────────────────────
  Object.assign(STRINGS_VI, {
    "connections live": "kết nối trực tuyến",
    "cooling down": "đang tạm nghỉ",
    "need a key": "cần khóa",
    "combos": "tổ hợp",
    "requests (24h)": "yêu cầu (24h)",
    "success rate": "tỷ lệ thành công",
    "No connections yet": "Chưa có kết nối",
    "Add an API key, or sign in to an account that includes model access.":
      "Thêm một khóa API, hoặc đăng nhập vào tài khoản có quyền truy cập mô hình.",
    "Add your first API key": "Thêm khóa API đầu tiên",
    "Try another name, or clear the search to see everything.":
      "Thử tên khác, hoặc xóa tìm kiếm để xem tất cả.",
    "All providers": "Mọi nhà cung cấp",
    "Edit endpoint": "Sửa điểm cuối",
    "Add API key": "Thêm khóa API",
    "Add account": "Thêm tài khoản",
    "ready": "sẵn sàng",
    "cooling": "tạm nghỉ",
    "failing": "lỗi",
    "no key": "không khóa",
    "connection": "kết nối",
    "connections": "kết nối",
    "model": "mô hình",
    "models": "mô hình",
    "Endpoints": "Điểm cuối",
    "No credential": "Không có thông tin xác thực",
    "Cooling down": "Đang tạm nghỉ",
    "Account": "Tài khoản",
    "Re-sign in": "Đăng nhập lại",
    "No usable credential stored. Edit this connection and enter the key again.":
      "Không có thông tin xác thực dùng được. Sửa kết nối này và nhập lại khóa.",
    "Clear now": "Xóa ngay",
    "not tested individually": "chưa kiểm tra riêng",
    "tested ok": "kiểm tra đạt",
    "test failed": "kiểm tra thất bại",
    "via": "qua",
    "key": "khóa",
    "weight": "trọng số",
    "priority": "độ ưu tiên",
    "never used": "chưa dùng",
    "req": "yêu cầu",

    // Add key modal
    "Add an API key": "Thêm khóa API",
    "Provider": "Nhà cung cấp",
    "Endpoint name (optional)": "Tên điểm cuối (tùy chọn)",
    "Model prefix": "Tiền tố mô hình",
    "Endpoint": "Điểm cuối",
    "Endpoint URL": "URL điểm cuối",
    "API key (optional)": "Khóa API (tùy chọn)",
    "Label (optional)": "Nhãn (tùy chọn)",
    "Weight": "Trọng số",
    "Add connection": "Thêm kết nối",
    "Enter a new endpoint": "Nhập điểm cuối mới",
    "Pick a provider.": "Chọn một nhà cung cấp.",
    "Choose a saved endpoint or enter a new endpoint URL.":
      "Chọn một điểm cuối đã lưu hoặc nhập URL điểm cuối mới.",
    "The endpoint must start with http:// or https://": "Điểm cuối phải bắt đầu bằng http:// hoặc https://",
    "Enter this provider's endpoint URL.": "Nhập URL điểm cuối của nhà cung cấp này.",
    "Enter the API key.": "Nhập khóa API.",
    "Connection added.": "Đã thêm kết nối.",
    "Test it now?": "Kiểm tra ngay?",
    "lbrouter can send one tiny request to confirm the key works, then pull the list of models this account can use.":
      "lbrouter có thể gửi một yêu cầu nhỏ để xác nhận khóa hoạt động, rồi lấy danh sách mô hình mà tài khoản này dùng được.",
    "Test and scan models": "Kiểm tra và quét mô hình",
    "Later": "Để sau",
    "Could not add connection": "Không thể thêm kết nối",
    "Endpoint saved.": "Đã lưu điểm cuối.",
    "Could not save the endpoint": "Không thể lưu điểm cuối",
    "Save endpoint": "Lưu điểm cuối",
    "Enter the endpoint URL.": "Nhập URL điểm cuối.",
    "Endpoint name": "Tên điểm cuối",
  });

  // ── Vietnamese — admin edit/test/oauth/combos ───────────────────────────
  Object.assign(STRINGS_VI, {
    "Edit connection": "Sửa kết nối",
    "Replace API key": "Thay khóa API",
    "Leave blank to keep the current key": "Để trống để giữ khóa hiện tại",
    "Priority": "Độ ưu tiên",
    "Request pacing": "Giãn cách yêu cầu",
    "Max concurrent requests": "Số yêu cầu đồng thời tối đa",
    "Minimum gap between requests (ms)": "Khoảng cách tối thiểu giữa các yêu cầu (ms)",
    "Extra random gap (ms)": "Khoảng ngẫu nhiên thêm (ms)",
    "Route through proxies": "Định tuyến qua proxy",
    "Proxy selection": "Chọn proxy",
    "No proxies configured.": "Chưa cấu hình proxy.",
    "Untick every proxy to send traffic direct.": "Bỏ chọn mọi proxy để gửi lưu lượng trực tiếp.",
    "Saved.": "Đã lưu.",
    "Could not save": "Không thể lưu",
    "saved": "đã lưu",
    "Test failed": "Kiểm tra thất bại",
    "Unknown error": "Lỗi không xác định",
    "Add manually": "Thêm thủ công",
    "Scan from provider": "Quét từ nhà cung cấp",
    "Only enabled models are routed to and offered when building a combo. Testing one sends it a real one-word request on this connection.":
      "Chỉ các mô hình được bật mới được định tuyến tới và hiện ra khi tạo tổ hợp. Kiểm tra một mô hình sẽ gửi một yêu cầu thật một từ trên kết nối này.",
    "Filter by id…": "Lọc theo id…",
    "No models yet.": "Chưa có mô hình.",
    "Nothing matches": "Không có mục nào khớp",
    "Remove this model?": "Xóa mô hình này?",
    "Use Disable to keep it in the list.": "Dùng Tắt để giữ nó trong danh sách.",
    "Used the built-in list": "Đã dùng danh sách có sẵn",
    "Enter models": "Nhập mô hình",
    "One model id per line": "Mỗi dòng một ID mô hình",
    "Save models": "Lưu mô hình",
    "Could not save models": "Không thể lưu mô hình",
    "Cooldown cleared.": "Đã xóa tạm nghỉ.",
    "Delete connection?": "Xóa kết nối?",
    "and its stored credential will be removed.": "và thông tin xác thực đã lưu sẽ bị xóa.",
    "Deleted.": "Đã xóa.",

    // OAuth
    "No account logins available": "Không có đăng nhập tài khoản nào",
    "None of the configured providers support OAuth sign-in.":
      "Không nhà cung cấp nào đã cấu hình hỗ trợ đăng nhập OAuth.",
    "Sign in with an account": "Đăng nhập bằng tài khoản",
    "Start sign-in": "Bắt đầu đăng nhập",
    "Could not start sign-in": "Không thể bắt đầu đăng nhập",
    "Paste the URL you were redirected to.": "Dán URL bạn được chuyển hướng tới.",
    "Signed in — connection created.": "Đã đăng nhập — đã tạo kết nối.",
    "Sign-in failed": "Đăng nhập thất bại",

    // Combos
    "No combos yet": "Chưa có tổ hợp",
    "A combo bundles several models behind one name, with a routing strategy of your choice.":
      "Tổ hợp gộp nhiều mô hình sau một tên, với chiến lược định tuyến do bạn chọn.",
    "Create a combo": "Tạo tổ hợp",
    "judge:": "trọng tài:",
    "Copy id": "Sao chép ID",
    "New combo": "Tổ hợp mới",
    "Strategy": "Chiến lược",
    "Models in this combo": "Mô hình trong tổ hợp này",
    "Priority order": "Thứ tự ưu tiên",
    "Judge model (fusion only)": "Mô hình trọng tài (chỉ hợp nhất)",
    "Sticky requests (round-robin only)": "Yêu cầu dính (chỉ luân phiên)",
    "Note (optional)": "Ghi chú (tùy chọn)",
    "What is this combo for?": "Tổ hợp này dùng để làm gì?",
    "Create combo": "Tạo tổ hợp",
    "Give the combo a name.": "Đặt tên cho tổ hợp.",
    "Select at least one model.": "Chọn ít nhất một mô hình.",
    "Could not save combo": "Không thể lưu tổ hợp",
    "Tick the models to include. The order they run in is set in the list below.":
      "Chọn các mô hình cần đưa vào. Thứ tự chạy được đặt trong danh sách bên dưới.",
    "Tick a model above to add it.": "Chọn một mô hình ở trên để thêm vào.",
    "Traffic weights": "Trọng số lưu lượng",
    "Save weights": "Lưu trọng số",
    "Weights saved.": "Đã lưu trọng số.",
    "Could not save weights": "Không thể lưu trọng số",
    "Model costs": "Chi phí mô hình",
    "Save costs": "Lưu chi phí",
    "Costs saved.": "Đã lưu chi phí.",
    "Could not save costs": "Không thể lưu chi phí",
    "Delete combo?": "Xóa tổ hợp?",
    "Could not load models": "Không thể tải mô hình",
    "No models to combine": "Không có mô hình để gộp",
    "Add a connection first, then scan or enter its models. Those models become the choices here.":
      "Thêm một kết nối trước, rồi quét hoặc nhập các mô hình của nó. Những mô hình đó sẽ thành các lựa chọn ở đây.",
    "Currently in this combo": "Hiện có trong tổ hợp này",
    "Fallback — first that works": "Dự phòng — cái đầu tiên chạy được",
    "Round-robin — take turns": "Luân phiên — lần lượt",
    "Weighted — share by capacity": "Có trọng số — chia theo năng lực",
    "Fusion — ask all, judge best": "Hợp nhất — hỏi tất cả, chọn tốt nhất",
    "Cheapest — lowest cost that works": "Rẻ nhất — chi phí thấp nhất mà vẫn chạy được",
  });

  // ── Vietnamese — admin keys / settings / usage ──────────────────────────
  Object.assign(STRINGS_VI, {
    "OpenAI-Compatible": "Tương thích OpenAI",
    "Anthropic-Compatible": "Tương thích Anthropic",
    "Base URL": "Base URL",
    "Chat endpoint": "Điểm cuối chat",
    "Responses endpoint": "Điểm cuối Responses",
    "Messages endpoint": "Điểm cuối messages",
    "Model field": "Trường mô hình",
    "No API keys yet": "Chưa có khóa API",
    "Create one and put it in your app's OpenAI API key field.":
      "Tạo một khóa và đặt vào trường OpenAI API key của ứng dụng.",
    "Rotate & copy": "Luân chuyển & sao chép",
    "Expires in (days)": "Hết hạn sau (ngày)",
    "Leave blank to never expire": "Để trống để không hết hạn",
    "Limit to models / combos": "Giới hạn cho mô hình / tổ hợp",
    "Request limit": "Hạn mức yêu cầu",
    "Leave blank for unlimited": "Để trống để không giới hạn",
    "Token limit": "Hạn mức token",
    "Add a connection or combo first to scope a key.":
      "Thêm kết nối hoặc tổ hợp trước để giới hạn khóa.",
    "Optional. Leave everything unchecked to allow all models and combos.":
      "Tùy chọn. Để trống tất cả để cho phép mọi mô hình và tổ hợp.",
    "Your new API key": "Khóa API mới của bạn",
    "Copy it now — it cannot be shown again.": "Sao chép ngay — không thể hiển thị lại.",
    "Copied to clipboard.": "Đã sao chép vào clipboard.",
    "Rotate API key?": "Luân chuyển khóa API?",
    "Rotate and copy": "Luân chuyển và sao chép",
    "Your replacement API key": "Khóa API thay thế của bạn",
    "Delete API key?": "Xóa khóa API?",
    "Any app still using this key will immediately get 401 errors.":
      "Mọi ứng dụng còn dùng khóa này sẽ nhận lỗi 401 ngay lập tức.",
    "Connect an app to lbrouter": "Kết nối ứng dụng với lbrouter",
    "lbrouter supports both OpenAI Chat Completions and Anthropic Messages clients.":
      "lbrouter hỗ trợ cả ứng dụng OpenAI Chat Completions và Anthropic Messages.",
    "a key from the API Keys tab": "một khóa từ tab Khóa API",

    // Settings / proxies
    "Applied immediately — no restart needed.": "Áp dụng ngay — không cần khởi động lại.",
    "Send a test email": "Gửi email thử",
    "Confirm your SMTP settings deliver. Uses the saved values — save first if you just changed them.":
      "Xác nhận cài đặt SMTP của bạn gửi được. Dùng các giá trị đã lưu — hãy lưu trước nếu bạn vừa đổi.",
    "Send test": "Gửi thử",
    "Enter an address first.": "Nhập địa chỉ trước.",
    "Sending…": "Đang gửi…",
    "Sent — check the inbox.": "Đã gửi — kiểm tra hộp thư.",
    "Settings saved.": "Đã lưu cài đặt.",
    "The server did not report any settings.": "Máy chủ không báo cáo cài đặt nào.",
    "No proxies": "Không có proxy",
    "Proxies are optional. Add one if a provider is blocked from your network, or to give an account a stable egress IP.":
      "Proxy là tùy chọn. Thêm một cái nếu nhà cung cấp bị chặn từ mạng của bạn, hoặc để cấp cho tài khoản một IP ra cố định.",
    "Add a proxy": "Thêm proxy",
    "Proxy URL": "URL proxy",
    "Name (optional)": "Tên (tùy chọn)",
    "Bypass list (optional)": "Danh sách bỏ qua (tùy chọn)",
    "Add proxy": "Thêm proxy",
    "Proxy added.": "Đã thêm proxy.",
    "Proxy test failed": "Kiểm tra proxy thất bại",
    "Delete proxy?": "Xóa proxy?",
    "Connections using it will fall back to a direct connection.":
      "Các kết nối dùng nó sẽ chuyển sang kết nối trực tiếp.",
    "Could not delete": "Không thể xóa",
    "Could not add proxy": "Không thể thêm proxy",
    "inactive": "không hoạt động",
    "never tested": "chưa kiểm tra",

    // Usage
    "Live updates on — this tab reloads every 5s.": "Đã bật cập nhật trực tiếp — tab này tải lại mỗi 5 giây.",
    "requests": "yêu cầu",
    "avg latency": "độ trễ trung bình",
    "input tokens": "token input",
    "cache read": "đọc bộ đệm",
    "cache write": "ghi bộ đệm",
    "cache hit rate": "tỷ lệ trúng bộ đệm",
    "cache saved": "bộ đệm tiết kiệm",
    "output tokens": "token output",
    "failures": "số lỗi",
    "By provider": "Theo nhà cung cấp",
    "By model": "Theo mô hình",
    "By key": "Theo khóa",
    "By user": "Theo người dùng",
    "(no key)": "(không khóa)",
    "No data yet": "Chưa có dữ liệu",
    "Once an app calls lbrouter, every request shows up here with its provider, latency and tokens.":
      "Khi một ứng dụng gọi lbrouter, mọi yêu cầu hiện ra ở đây kèm nhà cung cấp, độ trễ và token.",
    "Clear the usage log?": "Xóa nhật ký mức dùng?",
    "Statistics will restart from zero. Connections and combos are untouched.":
      "Số liệu thống kê sẽ bắt đầu lại từ đầu. Kết nối và tổ hợp không bị ảnh hưởng.",
    "Clear log": "Xóa nhật ký",
    "(deleted key)": "(khóa đã xóa)",
  });

  // ── Vietnamese — catalog/users/payments + static panel copy ─────────────
  Object.assign(STRINGS_VI, {
    "Nothing published yet": "Chưa phát hành gì",
    "Publish a combo to make it a model your portal users can attach to a key.":
      "Phát hành một tổ hợp để biến nó thành mô hình mà người dùng cổng có thể gắn vào khóa.",
    "Free to use": "Miễn phí sử dụng",
    "combo deleted": "tổ hợp đã xóa",
    "Unpublish": "Hủy phát hành",
    "Publish a combo": "Phát hành tổ hợp",
    "Display title": "Tiêu đề hiển thị",
    "Description": "Mô tả",
    "Access": "Quyền truy cập",
    "Paid (charge credit)": "Trả phí (trừ tín dụng)",
    "Visibility": "Hiển thị",
    "Public — listed to users": "Công khai — hiện cho người dùng",
    "Hidden — not listed": "Ẩn — không hiện",
    "Input price (USD per 1M tokens)": "Giá input (USD / 1 triệu token)",
    "Output price (USD per 1M tokens)": "Giá output (USD / 1 triệu token)",
    "Cache read price (USD per 1M tokens)": "Giá đọc bộ đệm (USD / 1 triệu token)",
    "Cache write price (USD per 1M tokens)": "Giá ghi bộ đệm (USD / 1 triệu token)",
    "Publish": "Phát hành",
    "Users will see this as a model they can attach to a key.":
      "Người dùng sẽ thấy nó như một mô hình có thể gắn vào khóa.",
    "Unpublish this combo?": "Hủy phát hành tổ hợp này?",
    "Unpublished.": "Đã hủy phát hành.",
    "Could not publish": "Không thể phát hành",
    "No portal accounts yet": "Chưa có tài khoản cổng nào",
    "Email users": "Gửi email cho người dùng",
    "Add credit": "Nạp tín dụng",
    "Apply": "Áp dụng",
    "Enter a non-zero amount.": "Nhập số tiền khác không.",
    "Manage": "Quản lý",
    "joined": "tham gia",
    "No recipients": "Không có người nhận",
    "No user has an email address yet.": "Chưa người dùng nào có địa chỉ email.",
    "Send to": "Gửi tới",
    "Selected users…": "Người dùng đã chọn…",
    "Recipients": "Người nhận",
    "Subject": "Tiêu đề",
    "Message": "Tin nhắn",
    // ── Email composer (rich editor + templates) ──
    "Undo": "Hoàn tác",
    "Redo": "Làm lại",
    "Bold": "Đậm",
    "Italic": "Nghiêng",
    "Underline": "Gạch chân",
    "Strikethrough": "Gạch ngang",
    "Bulleted list": "Danh sách dấu đầu dòng",
    "Numbered list": "Danh sách đánh số",
    "Quote": "Trích dẫn",
    "Monospace / code": "Đơn cách / mã",
    "Divider": "Đường kẻ",
    "Align left": "Căn trái",
    "Align centre": "Căn giữa",
    "Align right": "Căn phải",
    "Insert link": "Chèn liên kết",
    "Clear formatting": "Xoá định dạng",
    "Edit the raw HTML": "Sửa HTML gốc",
    "Preview the email": "Xem trước email",
    "Start from a template": "Bắt đầu từ mẫu",
    "Templates...": "Mẫu...",
    "Paragraph style": "Kiểu đoạn văn",
    "Paragraph": "Đoạn văn",
    "Title": "Tiêu đề",
    "Heading": "Đề mục",
    "Subheading": "Tiêu đề phụ",
    "HTML source": "Mã nguồn HTML",
    "Link address": "Địa chỉ liên kết",
    "Blank": "Trống",
    "Product announcement": "Thông báo sản phẩm",
    "Scheduled maintenance": "Bảo trì theo lịch",
    "Promotion / credit bonus": "Khuyến mãi / tặng tín dụng",
    "Monthly digest": "Bản tin hằng tháng",
    "Welcome / onboarding": "Chào mừng / hướng dẫn",
    "Feedback request": "Yêu cầu phản hồi",
    "Billing notice": "Thông báo thanh toán",
    "Replace the message?": "Thay thế tin nhắn?",
    "Replace": "Thay thế",
    "Write your message, or start from a template above.": "Viết tin nhắn, hoặc bắt đầu từ mẫu bên trên.",
    "Formatting buttons, raw HTML and a preview sit right above the message.":
      "Các nút định dạng, HTML gốc và bản xem trước nằm ngay trên tin nhắn.",
    "Enter a subject.": "Nhập tiêu đề.",
    "Write a message.": "Viết tin nhắn.",
    "Daily sending limit": "Giới hạn gửi mỗi ngày",
    "Pause between messages": "Khoảng nghỉ giữa các tin",
    "queued for after": "xếp hàng chờ sau",
    "queued": "đang xếp hàng",
    "Sent": "Đã gửi",
    "failed": "thất bại",
    "Pick at least one recipient.": "Chọn ít nhất một người nhận.",
    "Could not send": "Không thể gửi",
    "Role": "Vai trò",
    "User": "Người dùng",
    "operator": "nội bộ",
    "Admin": "Quản trị",
    "User updated.": "Đã cập nhật người dùng.",
    "Could not update user": "Không thể cập nhật người dùng",
    "Could not adjust credit": "Không thể điều chỉnh tín dụng",
    "No requests": "Không có yêu cầu",
    "Credit requests from portal users show up here.": "Yêu cầu tín dụng từ người dùng cổng hiện ra ở đây.",
    "Approve": "Duyệt",
    "Reject": "Từ chối",
    "Approve top-up": "Duyệt nạp tiền",
    "Reject request": "Từ chối yêu cầu",
    "Note to the user (optional)": "Ghi chú cho người dùng (tùy chọn)",
    "Approve & credit": "Duyệt & cộng tín dụng",
    "Approved and credited.": "Đã duyệt và cộng tín dụng.",
    "Request rejected.": "Đã từ chối yêu cầu.",
    "Could not resolve": "Không thể xử lý",
    "Webhook URL:": "URL webhook:",
    "Copy URL": "Sao chép URL",
    "Recent webhook deliveries": "Các lần giao webhook gần đây",
    "No online payments yet": "Chưa có thanh toán trực tuyến",
    "Checkouts started from the portal show up here, including ones that were abandoned or failed.":
      "Các lần thanh toán khởi tạo từ cổng hiện ra ở đây, kể cả những lần bị bỏ dở hoặc thất bại.",
    "Received": "Đã nhận",
    "Event": "Sự kiện",
    "Outcome": "Kết quả",
    "Charged": "Đã thu",
    "Credited": "Đã cộng",
    "Could not load requests:": "Không thể tải yêu cầu:",
    "Could not load users:": "Không thể tải người dùng:",
    "Could not load the catalog:": "Không thể tải danh mục:",
    "Could not load payments:": "Không thể tải thanh toán:",
    "Everyone with an email": "Mọi người có email",
    "Everyone active with an email": "Mọi người đang hoạt động có email",
    "no email (social login)": "không email (đăng nhập mạng xã hội)",
    "Current balance:": "Số dư hiện tại:",
    "Enter a positive amount to top up, or a negative amount to deduct.":
      "Nhập số dương để nạp, hoặc số âm để trừ.",
    ". Enter a positive amount to top up, or a negative amount to deduct.":
      ". Nhập số dương để nạp, hoặc số âm để trừ.",
    "The user is told their request was declined.": "Người dùng được thông báo yêu cầu đã bị từ chối.",
    "This credits": "Khoản này cộng",

    // Static panel copy (admin)
    "Each connection is one account or API key. Pick a provider to open its keys, and add several for one provider to have lbrouter balance across them.":
      "Mỗi kết nối là một tài khoản hoặc một khóa API. Chọn một nhà cung cấp để mở các khóa của nó, và thêm nhiều khóa cho một nhà cung cấp để lbrouter cân bằng giữa chúng.",
    "A combo is a virtual model. Call it as": "Tổ hợp là một mô hình ảo. Gọi nó như sau",
    "and lbrouter routes across the models inside it.": "và lbrouter định tuyến qua các mô hình bên trong nó.",
    "Search providers…": "Tìm nhà cung cấp…",
    "Search providers": "Tìm nhà cung cấp",
    "Sort: Name (A–Z)": "Sắp xếp: Tên (A–Z)",
    "Sort: Newest added": "Sắp xếp: Mới thêm nhất",
    "Sort: Oldest added": "Sắp xếp: Cũ nhất",
    "Sort providers": "Sắp xếp nhà cung cấp",
    "Sign in with account": "Đăng nhập bằng tài khoản",
    "Keys your own apps use to call lbrouter. They are stored hashed, so a key is shown only once.":
      "Khóa mà ứng dụng của bạn dùng để gọi lbrouter. Chúng được lưu dưới dạng băm, nên khóa chỉ hiển thị một lần.",
    "Publish combos to the user portal. A published combo is a \"model\" your users can attach to a key — free, or paid by the token.":
      "Phát hành tổ hợp lên cổng người dùng. Một tổ hợp đã phát hành là một \"mô hình\" mà người dùng có thể gắn vào khóa — miễn phí, hoặc trả theo token.",
    "Portal accounts. Top up a user's credit, change their role, or disable an account.":
      "Tài khoản cổng. Nạp tín dụng cho người dùng, đổi vai trò, hoặc vô hiệu hóa tài khoản.",
    "Credit requests from portal users. Approve to credit their wallet, or reject with a note. They're emailed the outcome.":
      "Yêu cầu tín dụng từ người dùng cổng. Duyệt để cộng vào ví của họ, hoặc từ chối kèm ghi chú. Họ được email báo kết quả.",
    "Show only requests awaiting a decision": "Chỉ hiện yêu cầu đang chờ quyết định",
    "Pending only": "Chỉ chờ xử lý",
    "Checkouts opened through PayPal, Stripe and Waffo, and what happened to each. Credit moves only when the provider confirms the payment; nothing here can change a wallet.":
      "Các lần thanh toán mở qua PayPal, Stripe và Waffo, và kết quả của từng lần. Tín dụng chỉ chuyển khi nhà cung cấp xác nhận thanh toán; không gì ở đây có thể thay đổi ví.",
    "Optional. Assign a proxy to a connection to route that account's traffic through it.":
      "Tùy chọn. Gán một proxy cho kết nối để định tuyến lưu lượng của tài khoản đó qua nó.",
    "Requests routed through lbrouter, newest first.": "Yêu cầu được định tuyến qua lbrouter, mới nhất trước.",
    "Reload this tab every few seconds while it is open": "Tải lại tab này vài giây một lần khi đang mở",
    "Last 24 hours": "24 giờ qua",
    "Last 7 days": "7 ngày qua",
    "Last 30 days": "30 ngày qua",
    "Management": "Quản lý",
    "Use the Anthropic Messages API and set": "Dùng Anthropic Messages API và đặt",
    "Combo": "Tổ hợp",
    "Cache": "Bộ đệm",
    "Error": "Lỗi",
    "In": "Input",

    // Settings groups (server-provided)
    "General": "Chung",
    "User portal": "Cổng người dùng",
    "Email (SMTP)": "Email (SMTP)",
    "Payments": "Thanh toán",

    // Gift codes
    "Gift codes": "Mã quà tặng",
    "Redeem a code": "Đổi mã",
    "Redeemed": "Đã đổi",
    "Redeem": "Đổi",
    "Enter a gift code.": "Nhập mã quà tặng.",
    "Code": "Mã",
    "Type": "Loại",
    "Value": "Giá trị",
    "When": "Thời gian",
    "Free tokens": "Token miễn phí",
    "Free-model tokens — extends the free allowance": "Token miễn phí — tăng hạn mức miễn phí",
    "Wallet credit — spendable on paid models": "Tín dụng ví — dùng cho mô hình trả phí",
    "New gift code": "Mã quà tặng mới",
    "Create code": "Tạo mã",
    "Credit amount (USD)": "Số tín dụng (USD)",
    "Max redemptions": "Số lần đổi tối đa",
    "Expires on (optional)": "Hết hạn vào (tùy chọn)",
    "Note (optional)": "Ghi chú (tùy chọn)",
    "Add note": "Thêm ghi chú",
    "Edit note": "Sửa ghi chú",
    "Note": "Ghi chú",
    "Save note": "Lưu ghi chú",
    "Note saved.": "Đã lưu ghi chú.",
    "Note cleared.": "Đã xóa ghi chú.",
    "Private to you: shown on this provider's card, never sent to users or clients.": "Chỉ mình bạn thấy: hiện trên thẻ nhà cung cấp này, không gửi cho người dùng hay client.",
    "0 = unlimited": "0 = không giới hạn",
    "Redemptions": "Lịch sử đổi",
    "Enable": "Bật",
    "Disable": "Tắt",
    "Active": "Đang hoạt động",
    "Expired": "Đã hết hạn",
    "Fully redeemed": "Đã đổi hết",
    "Off": "Tắt",
    "Nothing redeemed yet. Enter a code above to claim it.": "Chưa đổi mã nào. Nhập mã ở trên để nhận.",
    "No gift codes yet": "Chưa có mã quà tặng",
    "Create a code to gift credit or free tokens to your users.": "Tạo mã để tặng tín dụng hoặc token miễn phí cho người dùng.",
    "Each code can be redeemed once per account. A code may grant wallet credit, extra free-model tokens, or both.": "Mỗi mã chỉ đổi được một lần cho mỗi tài khoản. Mã có thể tặng tín dụng ví, thêm token miễn phí, hoặc cả hai.",
  });

  // Per-language tables, keyed by language code. English has none: it is the
  // source, so a lookup in "en" always returns the string unchanged.
  var STRINGS = { zh: STRINGS_ZH, vi: STRINGS_VI };
  var PATTERNS = { zh: PATTERNS_ZH, vi: PATTERNS_VI };

  var COMPILED = {};
  for (var lk in PATTERNS) {
    if (!Object.prototype.hasOwnProperty.call(PATTERNS, lk)) continue;
    COMPILED[lk] = [];
    for (var i = 0; i < PATTERNS[lk].length; i++) {
      var p = PATTERNS[lk][i];
      if (p[1] === null) continue; // placeholder/disabled
      try { COMPILED[lk].push([new RegExp(p[0]), p[1]]); } catch (e) { /* skip bad regex */ }
    }
  }

  // ── Core ─────────────────────────────────────────────────────────────────
  var LANG = "en";
  try {
    var stored = localStorage.getItem(LANG_KEY);
    if (LANGS.indexOf(stored) !== -1) LANG = stored;
  } catch (e) { /* storage denied: English for this session */ }

  function translateCore(core) {
    var table = STRINGS[LANG];
    if (!table) return core; // "en" (or an unknown tag): the source itself
    var hit = table[core];
    if (hit !== undefined) return hit;
    // Multi-line markup (a paragraph wrapped across source lines) carries
    // internal newlines and indentation; collapse them so the lookup matches the
    // dictionary's single-spaced key. The original keeps its whitespace for the
    // restore-to-English path.
    var norm = core.replace(/\s+/g, " ").trim();
    if (norm !== core) {
      hit = table[norm];
      if (hit !== undefined) return hit;
    }
    var rules = COMPILED[LANG] || [];
    for (var i = 0; i < rules.length; i++) {
      var re = rules[i][0];
      if (re.test(norm)) return norm.replace(re, rules[i][1]);
    }
    // A short data-free phrase embedded in a larger string ("3 ready",
    // "2 cooling") — translate the trailing word so a badge built from a count
    // still reads in the target language without a pattern for every count.
    var tail = /^(\d+)\s+([A-Za-z]+)$/.exec(norm);
    if (tail) {
      var w = table[tail[2]] !== undefined ? table[tail[2]] : (table[tail[2].toLowerCase()] || null);
      if (w !== null) return tail[1] + " " + w;
    }
    return core;
  }

  /** Translate one raw string, preserving its leading/trailing whitespace. */
  function applyLangText(raw) {
    if (LANG === "en") return raw;
    var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
    if (!m || !m[2]) return raw;
    return m[1] + translateCore(m[2]) + m[3];
  }

  /** Elements whose contents are data, not prose, and must not be translated. */
  function isData(el) {
    var node = el;
    while (node && node.nodeType === 1) {
      var tag = node.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "CODE" || tag === "PRE" || tag === "TEXTAREA") return true;
      if (node.classList && (node.classList.contains("mono") || node.classList.contains("code-block"))) return true;
      if (node.hasAttribute && node.hasAttribute("data-i18n-skip")) return true;
      node = node.parentElement;
    }
    return false;
  }

  function txText(node) {
    if (!node || node.nodeType !== 3) return;
    if (isData(node.parentElement)) return;
    if (node.__i18nSrc === undefined) node.__i18nSrc = node.nodeValue;
    var target = applyLangText(node.__i18nSrc);
    if (node.nodeValue !== target) node.nodeValue = target;
  }

  var ATTRS = ["placeholder", "title", "aria-label", "alt"];
  function txAttr(el, name) {
    if (!el || el.nodeType !== 1 || !name) return;
    if (ATTRS.indexOf(name) === -1) return;
    if (isData(el)) return;
    if (!el.__i18nAttr) el.__i18nAttr = {};
    if (el.__i18nAttr[name] === undefined) {
      var cur = el.getAttribute(name);
      if (cur === null) return;
      el.__i18nAttr[name] = cur;
    }
    var target = applyLangText(el.__i18nAttr[name]);
    if (el.getAttribute(name) !== target) el.setAttribute(name, target);
  }

  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { txText(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) {
      for (var a = 0; a < ATTRS.length; a++) {
        if (root.hasAttribute && root.hasAttribute(ATTRS[a])) txAttr(root, ATTRS[a]);
      }
    }
    // Attributes on descendants.
    if (root.querySelectorAll) {
      var sel = ATTRS.map(function (n) { return "[" + n + "]"; }).join(",");
      var holders = root.querySelectorAll(sel);
      for (var h = 0; h < holders.length; h++) {
        for (var k = 0; k < ATTRS.length; k++) {
          if (holders[h].hasAttribute(ATTRS[k])) txAttr(holders[h], ATTRS[k]);
        }
      }
    }
    // Text nodes.
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var n;
    while ((n = walker.nextNode())) txText(n);
    if (root.nodeType === 1 && root.firstChild && root.firstChild.nodeType === 3) txText(root.firstChild);
  }

  var observer = null;
  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === "childList") {
          for (var j = 0; j < m.addedNodes.length; j++) walk(m.addedNodes[j]);
        } else if (m.type === "characterData") {
          txText(m.target);
        } else if (m.type === "attributes") {
          txAttr(m.target, m.attributeName);
        }
      }
    });
    observer.observe(document.documentElement, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ATTRS
    });
  }

  function updateToggles() {
    var els = document.querySelectorAll("[data-lang-toggle]");
    var label = LANG_NAME[LANG]; // the button shows the *current* language
    var title = LANG_TITLE[LANG];
    for (var i = 0; i < els.length; i++) {
      // The button's own text is dynamic, so keep the translator off it: an
      // "__i18nSrc" here would re-translate the language name out from under us.
      els[i].setAttribute("data-i18n-skip", "");
      els[i].textContent = label + " ▾";
      els[i].setAttribute("title", title);
      els[i].setAttribute("aria-label", title);
      els[i].setAttribute("aria-haspopup", "true");
    }
    document.documentElement.lang = LANG_TAG[LANG] || "en";
  }

  // ── Language menu ────────────────────────────────────────────────────────
  var menuEl = null;
  var menuButton = null;

  function closeMenu() {
    if (menuEl && menuEl.parentNode) menuEl.parentNode.removeChild(menuEl);
    if (menuButton) menuButton.setAttribute("aria-expanded", "false");
    menuEl = null;
    menuButton = null;
  }

  /** Open the language list anchored under the button that was pressed. */
  function openMenu(button) {
    closeMenu();
    menuButton = button;
    var menu = document.createElement("div");
    menu.className = "i18n-menu";
    menu.setAttribute("data-i18n-skip", ""); // its labels are language names
    menu.setAttribute("role", "menu");

    for (var i = 0; i < LANGS.length; i++) {
      var code = LANGS[i];
      var item = document.createElement("button");
      item.type = "button";
      item.className = "i18n-menu-item" + (code === LANG ? " active" : "");
      item.setAttribute("role", "menuitem");
      item.setAttribute("data-lang", code);
      item.textContent = LANG_NAME[code];
      if (code === LANG) {
        var tick = document.createElement("span");
        tick.className = "i18n-menu-check";
        tick.textContent = "✓";
        item.appendChild(tick);
      }
      item.addEventListener("click", function (event) {
        applyLang(event.currentTarget.getAttribute("data-lang"), true);
        closeMenu();
      });
      menu.appendChild(item);
    }

    document.body.appendChild(menu);

    // Anchor under the button; flip above it if there is no room below.
    var rect = button.getBoundingClientRect();
    var top = rect.bottom + 6;
    var left = rect.right - menu.offsetWidth;
    if (left < 8) left = 8;
    if (top + menu.offsetHeight > window.innerHeight - 8) {
      top = rect.top - menu.offsetHeight - 6;
    }
    menu.style.top = Math.max(8, top) + "px";
    menu.style.left = left + "px";

    button.setAttribute("aria-expanded", "true");
    menuEl = menu;

    // Dismiss on an outside click, Escape, scroll, or resize.
    setTimeout(function () {
      document.addEventListener("mousedown", onDocDown, true);
      document.addEventListener("keydown", onKey, true);
      window.addEventListener("scroll", closeMenu, true);
      window.addEventListener("resize", closeMenu, true);
      var first = menu.querySelector(".i18n-menu-item");
      if (first) first.focus();
    }, 0);
  }

  function onDocDown(event) {
    if (menuEl && !menuEl.contains(event.target) && event.target !== menuButton) closeMenu();
  }
  function onKey(event) {
    if (event.key === "Escape") closeMenu();
  }

  /** Toggle-handler entry point: a click on a [data-lang-toggle] opens the menu. */
  function openMenuFor(button) {
    // Wire this button once; a second call is a no-op beyond opening again.
    if (!button.__i18nMenuWired) {
      button.__i18nMenuWired = true;
      button.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (menuEl && menuButton === button) closeMenu();
        else openMenu(button);
      });
    }
    return button;
  }

  function applyLang(lang, persist) {
    if (LANGS.indexOf(lang) === -1) return;
    LANG = lang;
    if (persist) {
      try { localStorage.setItem(LANG_KEY, lang); } catch (e) { /* ignore */ }
    }
    closeMenu();
    walk(document.documentElement);
    updateToggles();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](lang); } catch (e) { /* a listener must not break the switch */ }
    }
  }

  function cycle() {
    var next = LANGS[(LANGS.indexOf(LANG) + 1) % LANGS.length];
    applyLang(next, true);
  }

  var api = {
    lang: function () { return LANG; },
    setLang: function (l) { applyLang(l, true); },
    cycle: cycle,
    /** Open the language dropdown under a given button (or the first toggle). */
    openMenu: function (button) {
      openMenuFor(button || document.querySelector("[data-lang-toggle]"));
      if (button) openMenu(button);
    },
    retranslate: function () { walk(document.documentElement); },
    /** Register a callback fired after every language change (e.g. server sync). */
    onChange: function (fn) { if (typeof fn === "function") listeners.push(fn); },
    translate: function (s) { return LANG === "en" ? s : translateCore(s); },
    /** Boot: translate what is already on the page and start watching. */
    init: function () {
      // Wire every toggle button (a click opens the menu) before translating.
      var toggles = document.querySelectorAll("[data-lang-toggle]");
      for (var i = 0; i < toggles.length; i++) openMenuFor(toggles[i]);
      walk(document.documentElement);
      updateToggles();
      startObserver();
    }
  };

  window.I18N = api;
  window.setLang = function (l) { applyLang(l, true); };
})();
