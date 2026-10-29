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
 * Enabled languages: English (the source) and Simplified Chinese. Adding another
 * is one more dictionary object; nothing else changes.
 */
(function () {
  "use strict";

  var LANG_KEY = "brouter_lang";
  var LANGS = ["en", "zh"];
  /** The label a toggle shows: the language you would switch *to*. */
  var TOGGLE_LABEL = { en: "中文", zh: "EN" };
  var TOGGLE_TITLE = { en: "Switch to Chinese", zh: "Switch to English" };

  var listeners = [];

  // ── Dictionaries ─────────────────────────────────────────────────────────
  // Exact English string → translation. Keys are the trimmed text exactly as it
  // appears in the markup or the templates.
  var STRINGS = {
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
    "Account": "账户",
    "Settings": "设置",
    "Credit": "余额",
    "Sign out": "退出登录",
    "Sign in": "登录",
    "Sign up": "注册",
    "Get started": "开始使用",
    "Docs": "文档",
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
    "Model id": "模型 ID",
    "Try it": "试一试",
    "Copy the id to use in a request": "复制 ID 以在请求中使用",
    "Billing default — the operator has not set this cache price.":
      "计费默认值——运营者尚未设置此缓存价格。",
    "Cache read": "缓存读取",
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
    "Enter a subject.": "请输入主题。",
    "Write a message.": "请输入消息。",
    "Pick at least one recipient.": "请至少选择一位收件人。",
    "Could not send": "无法发送",
    "Role": "角色",
    "User": "用户",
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
    "Payments": "支付"
  };

  // Interpolated strings: the fixed words translate, the data rides through.
  // Each entry is [RegExpString, replacement]; the regex is built once below.
  var PATTERNS = [
    // Portal metrics and tables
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
    ["^(\\S+) — (\\S+)$", null]
  ];

  var COMPILED = [];
  for (var i = 0; i < PATTERNS.length; i++) {
    var p = PATTERNS[i];
    if (p[1] === null) continue; // placeholder/disabled
    try { COMPILED.push([new RegExp(p[0]), p[1]]); } catch (e) { /* skip bad regex */ }
  }

  // ── Core ─────────────────────────────────────────────────────────────────
  var LANG = "en";
  try {
    var stored = localStorage.getItem(LANG_KEY);
    if (LANGS.indexOf(stored) !== -1) LANG = stored;
  } catch (e) { /* storage denied: English for this session */ }

  function translateCore(core) {
    var hit = STRINGS[core];
    if (hit !== undefined) return hit;
    // Multi-line markup (a paragraph wrapped across source lines) carries
    // internal newlines and indentation; collapse them so the lookup matches the
    // dictionary's single-spaced key. The original keeps its whitespace for the
    // restore-to-English path.
    var norm = core.replace(/\s+/g, " ").trim();
    if (norm !== core) {
      hit = STRINGS[norm];
      if (hit !== undefined) return hit;
    }
    for (var i = 0; i < COMPILED.length; i++) {
      var re = COMPILED[i][0];
      if (re.test(norm)) return norm.replace(re, COMPILED[i][1]);
    }
    // A short data-free phrase embedded in a larger string ("3 ready",
    // "2 cooling") — translate the trailing word so a badge built from a count
    // still reads in the target language without a pattern for every count.
    var tail = /^(\d+)\s+([A-Za-z]+)$/.exec(norm);
    if (tail) {
      var w = STRINGS[tail[2]] !== undefined ? STRINGS[tail[2]] : (STRINGS[tail[2].toLowerCase()] || null);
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
    for (var i = 0; i < els.length; i++) {
      els[i].textContent = TOGGLE_LABEL[LANG];
      els[i].setAttribute("title", TOGGLE_TITLE[LANG]);
      els[i].setAttribute("aria-label", TOGGLE_TITLE[LANG]);
    }
    document.documentElement.lang = LANG === "zh" ? "zh-CN" : "en";
  }

  function applyLang(lang, persist) {
    if (LANGS.indexOf(lang) === -1) return;
    LANG = lang;
    if (persist) {
      try { localStorage.setItem(LANG_KEY, lang); } catch (e) { /* ignore */ }
    }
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
    retranslate: function () { walk(document.documentElement); },
    /** Register a callback fired after every language change (e.g. server sync). */
    onChange: function (fn) { if (typeof fn === "function") listeners.push(fn); },
    translate: function (s) { return LANG === "en" ? s : translateCore(s); },
    /** Boot: translate what is already on the page and start watching. */
    init: function () {
      walk(document.documentElement);
      updateToggles();
      startObserver();
    }
  };

  window.I18N = api;
  // Expose the cycle as a global so inline onclick="I18N.cycle()" works even if
  // the app has not wired a handler.
  window.setLang = function (l) { applyLang(l, true); };
})();
