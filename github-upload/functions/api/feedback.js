// レート制限のキーに使う送信元の識別子。
//
// CF-Connecting-IP をそのまま使うと、IPv6では回避できてしまう。IPv6は1契約者に
// /64（アドレス2^64個）が割り当たるのが普通で、アドレスを1つずらすだけで別人として
// 扱われる。IPv4なら効く上限が、IPv6では素通りする。
//
// そこでIPv6は /64（先頭4ハクステット）へ丸めてから鍵にする。実運用の割当単位に
// 合わせることで、同一契約者からの試行を1つのバケツにまとめられる。
// IPv4はそのまま使う（NAT配下の同居利用者を巻き込む範囲を広げないため）。
//
// 「::」の省略記法があるので、素朴に ":" で切ると桁数を取り違える。展開してから丸める。
export function rateLimitClientKey(rawIp) {
  const ip = String(rawIp || "").trim().toLowerCase();
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip; // IPv4 かそれ以外はそのまま
  // IPv4射影アドレス（::ffff:203.0.113.1）は末尾のIPv4として扱う
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  const zoneless = ip.split("%")[0];
  const [head, tail = ""] = zoneless.split("::");
  const headParts = head ? head.split(":").filter(Boolean) : [];
  const tailParts = tail ? tail.split(":").filter(Boolean) : [];
  if (headParts.length + tailParts.length > 8) return ip; // 壊れた入力はそのまま
  const fill = zoneless.includes("::") ? 8 - headParts.length - tailParts.length : 0;
  if (fill < 0) return ip;
  const full = [...headParts, ...Array(fill).fill("0"), ...tailParts];
  if (full.length !== 8) return ip;
  // /64 = 先頭4ハクステット。桁を揃えて表記ゆれ（0 と 0000）を吸収する。
  return full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

// WordBank のユーザー要望・フィードバックを受け取る Pages Function（書き込み専用）。
//
// 契約:
//   POST /api/feedback  body: { category, message, contact?, appVersion? }
//        -> 200 { ok: true }
//   その他のメソッド     -> 405
//
// 【設計方針: 開発者だけが読める】
//   読み取り用のエンドポイントは意図的に用意しない。GET も 405。
//   投稿された内容は Cloudflare D1 の feedback テーブルに入るだけで、閲覧は
//   D1 ダッシュボードの SQL（Cloudflareアカウント所有者のみ実行可能）で行う。
//   これにより「他のユーザーがフィードバックを読む経路」が構造的に存在しない。
//
// 【プライバシー】
//   同期キー（?w=）・IPアドレスは受け取らないし保存もしない。連絡先は任意。UAも保存しない。
//   メール通知の送信上限だけは「同じ相手か」を数える必要があるため、IPを
//   不可逆に潰した8バイトを rate_limits のキーに使う（feedback テーブル側には
//   一切入らず、投稿内容とも結び付かない）。窓が明けた行は掃除して残さない。
//
// 【メール通知】
//   保存に成功したら、設定されていれば通知メールを1通送る。宛先・差出人・APIキーは
//   すべて Cloudflare 側の環境変数／シークレットで与える。このリポジトリは公開なので、
//   宛先アドレスをソースにもクライアントにも書かない（未設定なら通知しないだけ）。
//     FEEDBACK_MAIL_TO     宛先（シークレット）
//     FEEDBACK_MAIL_FROM   差出人（プロバイダで許可されたアドレス）
//     RESEND_API_KEY       Resend を使う場合のAPIキー
//     BREVO_API_KEY        Brevo を使う場合のAPIキー（RESEND_API_KEY が優先）
//     FEEDBACK_RATE_LIMIT_SECRET  任意。送信上限のIPキーをHMAC化する胡椒
//   送信は fail-open。失敗しても投稿は D1 に残っており、ユーザーには 200 を返す
//   （送れなかったことでユーザーの要望が消えるほうが害が大きい）。
//
// 同期API（wordsnap-state.js）とは完全に別ファイル・別テーブルで、既存の保存・
// 同期の経路には一切触れない。feedback テーブルが無い場合は 503 を返すだけ。

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

// 受信bodyの上限。本文2000＋連絡先200＋JSONの装飾でも十分収まる小さめの値にして、
// 巨大なペイロードはJSONパース前に弾く（スパム・DoS対策）。
const MAX_RAW_BODY = 16_000;
const MAX_MESSAGE = 2000;
const MAX_CONTACT = 200;
const MAX_APP_VERSION = 40;
const CATEGORIES = new Set(["request", "bug", "other"]);

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...HEADERS, ...extraHeaders },
  });
}

// 制御文字を除いた文字列を最大長で切り詰めて返す。タブ(0x09)・改行(0x0A)・復帰(0x0D)
// は本文の体裁として許可し、それ以外の C0 制御文字・DEL(0x7F)・C1 制御文字(0x80-0x9F)を落とす。
// 正規表現リテラルに生の制御文字を書くとソースが壊れるため、コードポイントで判定する。
function cleanText(value, maxLength) {
  if (typeof value !== "string") return "";
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code >= 0x7f && code <= 0x9f) continue; // DEL と C1 制御文字
    out += ch;
  }
  return out.slice(0, maxLength);
}

// 投稿欄へ秘密が貼られる事故は必ず起きる（「動かないので設定を全部貼ります」）。
// 貼られた時点で利用者の手は離れているので、こちら側で保存とメール送信の前に伏せる。
// 拒否ではなく伏せ字にするのは、本文には本物の要望が混じっているため。
// telemetry.js と同じ考え方だが、両APIは独立させる方針なので実装は別に持つ。
// wa_ はアカウントID。
const SECRET_PATTERN = /w(s|k|r|v|a)?_[0-9a-f]{16,}/gi;
// トークンは `{"accountId":` を base64url にした固定の頭（eyJhY2NvdW50SWQi）＋"."＋43 文字の HMAC。
const ACCOUNT_TOKEN_PATTERN = /eyJhY2NvdW50SWQi[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{43}/g;
// challenge はちょうど 43 文字の base64url。メールのローカル部・ドメイン・URL の一部は除くため前後の文字を見る。
const CHALLENGE_PATTERN = /(^|[^A-Za-z0-9_.@/+-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_.@/+-])/g;
const AI_KEY_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/g,          // Gemini
  /gsk_[0-9A-Za-z]{20,}/g,            // Groq
  /sk-(?:proj-)?[0-9A-Za-z_-]{20,}/g, // OpenAI形式
  /(?:ghp_|github_pat_)[0-9A-Za-z_]{20,}/g,
];
// URLのクエリを伏せる。終端は「空白」だけでなく日本語の句読点・閉じ括弧も見る。
// 日本語には単語間の空白が無いため、空白だけを終端にすると
// 「https://…?w=xxx。同期できません」の**句点以降が丸ごと消える**。
// 伏せるつもりで本文を捨てるのは、要望を受け取る口として最悪の壊れ方。
const URL_TERMINATORS = "\\s、。，．！？」』）】〕〉》・…";
const URL_QUERY_PATTERN = new RegExp(
  `\\b(https?://[^${URL_TERMINATORS}?#]+)\\?[^#${URL_TERMINATORS}]*`,
  "gi",
);
// 同期の貼り付け欄が受け付ける3形式は、クエリでも単独の断片でも伏せる。
const W_QUERY_PATTERN = new RegExp(
  `(^|[?&\\s\\p{Ps}\\p{Pi}<"'\\x60])((?:w|wordsnap|syncId)=)` +
  // w="key" のように値だけを引用した場合も、開き引用符を残して値を伏せる。
  `(["'\\x60](?=[a-z0-9_-]))?[^&#${URL_TERMINATORS}\\p{Pe}\\p{Pf}>"'\\x60]*`,
  "gimu",
);

function redactSecrets(value) {
  let out = String(value || "")
    .replace(URL_QUERY_PATTERN, "$1?[伏せ字]")
    .replace(W_QUERY_PATTERN, "$1$2$3[伏せ字]")
    .replace(SECRET_PATTERN, "[伏せ字]")
    .replace(ACCOUNT_TOKEN_PATTERN, "[伏せ字]")
    .replace(CHALLENGE_PATTERN, "$1[伏せ字]");
  for (const pattern of AI_KEY_PATTERNS) out = out.replace(pattern, "[伏せ字]");
  return out;
}

// Content-Typeは「essence（型/サブタイプ）」だけで判定する。部分一致だと
// `text/plain;x=application/json` のように、ブラウザがプリフライトなしで送れる
// simple POST（essenceはtext/plain）を通してしまい、クロスサイトからの
// 書き込み経路になる。パラメータ（charset等）は許可する。
function isJsonContentType(value) {
  const essence = String(value || "").split(";", 1)[0].trim().toLowerCase();
  return essence === "application/json";
}

// クロスサイトからの書き込みを止める二重目の防御。
// POSTでは主要ブラウザが必ず Origin を送るため、付いていて自分のオリジンと
// 違えば拒否する。Origin が無いクライアント（curl等の非ブラウザ）は
// CSRFの担い手にならないので通す。Sec-Fetch-Site は付いていれば併せて見る。
function isSameOriginRequest(request) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false; // 解釈できない Origin は信用しない
  }
}

// body をストリームで読み、上限バイトを超えた時点で打ち切る（Content-Length 詐称・
// chunked 送信でも request.text() で全量をバッファせずに済ませる DoS 対策）。
async function readBodyCapped(request, maxBytes) {
  if (!request.body) {
    const text = await request.text();
    if (text.length > maxBytes) {
      const error = new Error("payload too large");
      error.tooLarge = true;
      throw error;
    }
    return text;
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // 中断失敗は無視（例外で処理は打ち切られる）
      }
      const error = new Error("payload too large");
      error.tooLarge = true;
      throw error;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

// ---- メール通知 ----

const MAIL_TIMEOUT_MS = 8000;
const MAIL_USER_AGENT = "WordBank-Feedback/1.0";
const CATEGORY_LABELS = { request: "要望", bug: "不具合", other: "その他" };

// 通知は公開・無認証のエンドポイントから発火するため、そのままでは受信箱への
// フラッド経路になる。IP単位と全体の時間・日次で上限を掛け、超えた分は「保存はするが
// メールは出さない」に倒す（投稿自体は D1 に残るので失われない）。
const MAIL_RATE_LIMITS = [
  { scope: "ip", limit: 5, windowMs: 60 * 60 * 1000 },
  { scope: "all", limit: 60, windowMs: 60 * 60 * 1000 },
  { scope: "day", limit: 90, windowMs: 24 * 60 * 60 * 1000 },
];

// 送信先が設定されていなければ null を返す＝通知しない（現行どおり D1 保存のみ）。
function mailConfig(env) {
  const to = String(env?.FEEDBACK_MAIL_TO || "").trim();
  const from = String(env?.FEEDBACK_MAIL_FROM || "").trim();
  if (!to || !from) return null;
  const resendKey = String(env?.RESEND_API_KEY || "").trim();
  if (resendKey) return { provider: "resend", to, from, key: resendKey };
  const brevoKey = String(env?.BREVO_API_KEY || "").trim();
  if (brevoKey) return { provider: "brevo", to, from, key: brevoKey };
  return null;
}

// `no-reply@example.com` または `WordBank <no-reply@example.com>` の1件だけを受理する。
// 設定ミス（改行混入・複数アドレス・閉じていない山括弧）は黙って通さず null にして
// 送信自体を見送る — 壊れた値をプロバイダへ渡しても失敗して枠を無駄にするだけ。
const MAILBOX_PATTERN = /^(?:([^<>@\n\r]*?)\s*<\s*([^\s<>@,;]+@[^\s<>@,;]+)\s*>|([^\s<>@,;]+@[^\s<>@,;]+))$/;

function parseMailbox(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed || /[\r\n,;]/.test(trimmed)) return null;
  const match = MAILBOX_PATTERN.exec(trimmed);
  if (!match) return null;
  const address = match[2] || match[3];
  if (!address || !/^[^@]+@[^@]+\.[^@]+$/.test(address)) return null;
  const name = (match[1] || "").trim().replace(/^"(.*)"$/, "$1").trim();
  return { address, name: name || "WordBank", raw: trimmed };
}

// 件名にはユーザー入力を一切入れない。ヘッダに本文が混ざる経路を作らないためと、
// 受信箱でのなりすまし（件名だけ見て別サービスの通知に見える）を防ぐため。
function mailSubject(category) {
  return `[WordBank] 新しいフィードバック（${CATEGORY_LABELS[category] || category}）`;
}

function mailBody({ category, message, contact, appVersion, createdAt }) {
  return [
    "WordBank にフィードバックが届きました。",
    "",
    `種別: ${CATEGORY_LABELS[category] || category}（${category}）`,
    `受信: ${new Date(createdAt).toISOString()}`,
    `アプリ版: ${appVersion || "(未記入)"}`,
    `連絡先: ${contact || "(未記入)"}`,
    "",
    "--- 本文 ---",
    message,
    "",
    "--- ",
    "連絡先はユーザーの自己申告であり検証していない。返信する前に内容を確認すること。",
    "全文は D1 の feedback テーブルにも保存されている。",
  ].join("\n");
}

// IPをそのままキーにすると「IPアドレスは保存しない」という本ファイルの契約を破る。
// 上限判定に必要なのは「同じ相手か」だけなので、不可逆なハッシュに落として保存する。
// 素のSHA-256はIPv4なら総当たりで逆引きできる。FEEDBACK_RATE_LIMIT_SECRET があれば
// HMACにして総当たりを封じる。必須にはしない — 未設定で通知が黙って止まるほうが、
// 「rate_limits を読める者（＝アカウント所有者）だけが逆引きできる」より害が大きい。
async function ipBucket(env, ip) {
  const encoder = new TextEncoder();
  const pepper = String(env?.FEEDBACK_RATE_LIMIT_SECRET || "");
  let digest;
  if (pepper) {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(pepper),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    digest = await crypto.subtle.sign("HMAC", key, encoder.encode(ip));
  } else {
    digest = await crypto.subtle.digest("SHA-256", encoder.encode(`wordbank-fb-mail ${ip}`));
  }
  return Array.from(new Uint8Array(digest).slice(0, 8))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// wordsnap-state.js の同名処理と同じ rate_limits テーブルを使うが、feedback.js は
// 同期APIから独立させる方針なので意図的に別実装として持つ。
//
// 保存（feedback テーブル）と違い、ここは fail-CLOSED にする。上限を確かめられない
// まま送ると、公開・無認証の投稿口が無制限のメール送信路になるため。通知を見送っても
// 投稿本体は D1 に残っているので要望は失われない。
async function mailRateLimited(env, request) {
  const db = env.DB;
  const now = Date.now();
  let keys;
  try {
    const bucket = await ipBucket(env, rateLimitClientKey(request.headers.get("CF-Connecting-IP")));
    keys = MAIL_RATE_LIMITS.map((rule) => ({
      rule,
      key: rule.scope === "ip"
        ? `fb-mail:${bucket}`
        : rule.scope === "all"
          ? "fb-mail:all"
          : "fb-mail-day:all",
    }));
  } catch {
    return true;
  }

  try {
    // まずすべて読んで判定する。一部だけ消費して他で止まると、送っていないのに
    // 枠が減る（カウンタ同士が食い違う）ため、消費は判定が全部通ってから行う。
    for (const { rule, key } of keys) {
      const current = await db
        .prepare("SELECT window_start, count FROM rate_limits WHERE rl_key = ?")
        .bind(key)
        .first();
      const expired = !current || now >= Number(current.window_start) + rule.windowMs;
      if (!expired && Number(current.count) >= rule.limit) return true;
    }

    for (const { rule, key } of keys) {
      const expiryCutoff = now - rule.windowMs;
      const result = await db
        .prepare(
          `INSERT INTO rate_limits (rl_key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT(rl_key) DO UPDATE SET
             window_start = CASE
               WHEN rate_limits.window_start <= ? THEN excluded.window_start
               ELSE rate_limits.window_start
             END,
             count = CASE
               WHEN rate_limits.window_start <= ? THEN 1
               ELSE rate_limits.count + 1
             END
           WHERE rate_limits.window_start <= ? OR rate_limits.count < ?`,
        )
        .bind(key, now, expiryCutoff, expiryCutoff, expiryCutoff, rule.limit)
        .run();
      // 同時実行で埋まった場合。読み取り判定を通っていても、ここで負けたら送らない。
      if (Number(result?.meta?.changes) === 0) return true;
    }
  } catch {
    return true;
  }

  // 窓が明けた行は上限判定にもう使われない。IPごとに1行増えるので、送信のたびに
  // 期限切れを掃除して滞留させない（送信自体が上限付きなので回数は高々60回/時）。
  try {
    await db
      // LIKE は主キー索引を使えず全表を読むので、接頭辞の範囲（':' の次は ';'）で絞る。
      .prepare("DELETE FROM rate_limits WHERE rl_key >= 'fb-mail:' AND rl_key < 'fb-mail;' AND window_start <= ?")
      .bind(now - MAIL_RATE_LIMITS[0].windowMs)
      .run();
  } catch {
    // 掃除に失敗しても上限判定の結果は変わらない。
  }
  return false;
}

// 保存そのものの上限。ここが無いと、公開・無認証の投稿口から D1 の feedback テーブルへ
// 無制限にINSERTでき、容量と費用を一方的に増やされる（メール側の上限は通知しか止めない）。
// 利用者2名の実使用は「ごく稀に1件」なので、この枠は実用上まったく当たらない。
//
// 枠はメール通知側（IP 5件/時・全体 60件/時・全体 90件/日）より必ず緩くする。
// 保存のほうが厳しいと、通知の上限に達する前に保存で止まり、メール側の上限が
// 一度も効かない死んだ設定になってしまう。保存＝外側の粗い上限、通知＝内側の厳しい上限。
const SAVE_RATE_LIMITS = [
  { scope: "ip", limit: 30, windowMs: 60 * 60 * 1000 },
  { scope: "all", limit: 200, windowMs: 60 * 60 * 1000 },
];

// メール側と違い、ここは fail-OPEN にする。上限用の rate_limits と保存先の feedback は
// 同じD1にあるため、上限を確かめられない状況では保存自体も失敗する見込みが高い。
// 判定できないだけで本物の要望を捨てるほうが害が大きい。
async function saveRateLimited(env, request) {
  const db = env.DB;
  const now = Date.now();
  let keys;
  try {
    const bucket = await ipBucket(env, rateLimitClientKey(request.headers.get("CF-Connecting-IP")));
    keys = SAVE_RATE_LIMITS.map((rule) => ({
      rule,
      key: rule.scope === "ip" ? `fb-save:${bucket}` : "fb-save:all",
    }));
  } catch {
    return false;
  }

  try {
    // 先に両方を読んで判定する。片方だけ消費して他方で止まると、保存していないのに
    // 枠が減る。消費は判定が全部通ってから行う（メール側と同じ順序）。
    for (const { rule, key } of keys) {
      const current = await db
        .prepare("SELECT window_start, count FROM rate_limits WHERE rl_key = ?")
        .bind(key)
        .first();
      const expired = !current || now >= Number(current.window_start) + rule.windowMs;
      if (!expired && Number(current.count) >= rule.limit) return true;
    }

    for (const { rule, key } of keys) {
      const expiryCutoff = now - rule.windowMs;
      const result = await db
        .prepare(
          `INSERT INTO rate_limits (rl_key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT(rl_key) DO UPDATE SET
             window_start = CASE
               WHEN rate_limits.window_start <= ? THEN excluded.window_start
               ELSE rate_limits.window_start
             END,
             count = CASE
               WHEN rate_limits.window_start <= ? THEN 1
               ELSE rate_limits.count + 1
             END
           WHERE rate_limits.window_start <= ? OR rate_limits.count < ?`,
        )
        .bind(key, now, expiryCutoff, expiryCutoff, expiryCutoff, rule.limit)
        .run();
      // 同時実行で埋まった場合。読み取り判定を通っていても、ここで負けたら保存しない。
      if (Number(result?.meta?.changes) === 0) return true;
    }
  } catch {
    return false;
  }

  // 窓が明けた行はもう上限判定に使われない。キーはIP単位なので放置すると増え続ける。
  try {
    await db
      // LIKE は主キー索引を使えず全表を読むので、接頭辞の範囲（':' の次は ';'）で絞る。
      .prepare("DELETE FROM rate_limits WHERE rl_key >= 'fb-save:' AND rl_key < 'fb-save;' AND window_start <= ?")
      .bind(now - SAVE_RATE_LIMITS[0].windowMs)
      .run();
  } catch {
    // 掃除に失敗しても上限判定の結果は変わらない。
  }
  return false;
}

// 送信の失敗は投稿を落とさないために握り潰す。そのままだと症状が「静かに来ない」
// だけになり切り分けようがないので、経路の分岐だけを固定文言で残す。
// 宛先・APIキー・投稿本文はいずれもログに出さない（`wrangler pages deployment tail`
// は誰でも見るものではないが、秘密を置く場所でもない）。
function mailLog(stage, detail) {
  console.log(`[feedback-mail] ${stage}${detail ? ` ${detail}` : ""}`);
}

async function sendFeedbackMail(env, request, record) {
  const config = mailConfig(env);
  if (!config) {
    // どの設定が欠けているかだけを示す。値は出さない。
    // absent（未設定）と empty（設定はされているが中身が空）を分けるのが要点 —
    // 対話プロンプトへの貼り付けに失敗すると secret list には出るのに空になり、
    // 真偽だけでは「設定したのに効かない」と見分けがつかない。
    const state = (value) => {
      if (value === undefined || value === null) return "absent";
      return String(value).trim() ? "set" : "empty";
    };
    mailLog(
      "skip: not configured",
      `to=${state(env?.FEEDBACK_MAIL_TO)} from=${state(env?.FEEDBACK_MAIL_FROM)}`
        + ` resend=${state(env?.RESEND_API_KEY)} brevo=${state(env?.BREVO_API_KEY)}`,
    );
    return false;
  }
  const to = parseMailbox(config.to);
  const from = parseMailbox(config.from);
  if (!to || !from) {
    mailLog("skip: malformed address", `to=${Boolean(to)} from=${Boolean(from)}`);
    return false;
  }
  if (await mailRateLimited(env, request)) {
    mailLog("skip: rate limited or counter unavailable");
    return false;
  }

  const subject = mailSubject(record.category);
  const text = mailBody(record);
  // 返信先にユーザー申告の連絡先を入れない（未検証のアドレスを差出人相当に置くと
  // 第三者を騙る踏み台になる）。連絡先は本文にだけ載せる。
  const init = {
    method: "POST",
    signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
  };
  let url;
  if (config.provider === "resend") {
    url = "https://api.resend.com/emails";
    init.headers = {
      authorization: `Bearer ${config.key}`,
      "content-type": "application/json",
      // Resend は直接のHTTP呼び出しに User-Agent を要求し、無いと403を返す。
      // Workers の fetch は自動では付けないので明示する（秘密情報は載せない）。
      "user-agent": MAIL_USER_AGENT,
    };
    init.body = JSON.stringify({ from: from.raw, to: [to.address], subject, text });
  } else {
    url = "https://api.brevo.com/v3/smtp/email";
    init.headers = {
      "api-key": config.key,
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": MAIL_USER_AGENT,
    };
    init.body = JSON.stringify({
      sender: { email: from.address, name: from.name },
      to: [{ email: to.address }],
      subject,
      textContent: text,
    });
  }

  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    mailLog("failed: network", `${config.provider} ${error?.name || "error"}`);
    throw error;
  }
  if (!response.ok) {
    // 本文にはAPIキーも宛先も含めない。原因追跡はステータスだけで足りる。
    mailLog("failed: provider", `${config.provider} ${response.status}`);
    throw new Error(`mail provider responded ${response.status}`);
  }
  mailLog("sent", config.provider);
  return true;
}

export async function onRequest(context) {
  const { request, env } = context;

  // 書き込み専用: POST 以外は一律 405（GET を含む＝公開の読み取り経路を作らない）。
  if (request.method !== "POST") {
    return json({ error: "method not allowed" }, 405, { allow: "POST" });
  }

  // 現行クライアントはJSONで送信する。simple POSTになり得る非JSON本文は、
  // クロスサイトからの踏み台利用を防ぐためストレージへ触れる前に拒否する。
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return json({ error: "unsupported media type" }, 415);
  }

  if (!isSameOriginRequest(request)) {
    return json({ error: "cross-site request" }, 403);
  }

  if (!env || !env.DB) {
    return json({ error: "storage unavailable" }, 503);
  }

  // bodyサイズの上限。Content-Length があれば先に、無ければ読み取ったテキスト長で確認。
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RAW_BODY) {
    return json({ error: "payload too large" }, 413);
  }

  let raw;
  try {
    raw = await readBodyCapped(request, MAX_RAW_BODY);
  } catch (error) {
    if (error && error.tooLarge) return json({ error: "payload too large" }, 413);
    return json({ error: "invalid body" }, 400);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return json({ error: "invalid json" }, 400);
  }

  // 長さを切り詰めてから伏せる。先に伏せると、伏せ字で伸びた分だけ本文が削れる。
  // 空判定は伏せる前の値で行う（伏せ字だけになった投稿も「内容あり」として受ける）。
  const cleanedMessage = cleanText(payload.message, MAX_MESSAGE).trim();
  if (!cleanedMessage) {
    return json({ error: "message required" }, 400);
  }
  const message = redactSecrets(cleanedMessage);
  const rawCategory = typeof payload.category === "string" ? payload.category.trim() : "other";
  const category = CATEGORIES.has(rawCategory) ? rawCategory : "other";
  const contact = redactSecrets(cleanText(payload.contact, MAX_CONTACT).trim());
  const appVersion = redactSecrets(cleanText(payload.appVersion, MAX_APP_VERSION).trim());
  // プライバシー優先: User-Agent は保存しない（開示を増やさず、最小データに徹する）。
  // 列はスキーマ安定のため残し、常に空文字を入れる。
  const userAgent = "";

  // 保存の上限は、入力が妥当だと確かめた後・D1へ書く直前に見る。
  // 先に見ると、形式が不正な要求だけで枠を減らせてしまう。
  if (await saveRateLimited(env, request)) {
    return json({ error: "rate limited", code: "rate-limited" }, 429);
  }

  // 時刻は prepare() の後に取る（メール通知の追加前と同じ評価順を保つ）。
  let createdAt;
  try {
    const statement = env.DB.prepare(
      "INSERT INTO feedback (created_at, category, message, contact, app_version, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
    );
    createdAt = Date.now();
    await statement.bind(createdAt, category, message, contact, appVersion, userAgent).run();
  } catch (error) {
    // feedback テーブル未適用や一時障害。内部詳細は返さない。
    const missingTable = /no such table/i.test(String(error && error.message));
    return json(
      { error: missingTable ? "storage unavailable" : "could not save" },
      missingTable ? 503 : 500,
    );
  }

  // 保存が確定してから通知する。送信の成否は応答に影響させない（fail-open）。
  // waitUntil があれば応答を待たせずに裏で送る。無い環境（テスト等）では
  // 応答前に送りきる — どちらの経路でも例外はここで飲み込む。
  try {
    const notify = sendFeedbackMail(env, request, {
      category,
      message,
      contact,
      appVersion,
      createdAt,
    }).catch(() => false);
    if (typeof context.waitUntil === "function") {
      // waitUntil の登録自体が投げる可能性も潰す（保存済みなのに500にしない）。
      context.waitUntil(notify);
    } else {
      await notify;
    }
  } catch {
    // 通知の都合で保存済みの投稿を失敗扱いにはしない。
  }

  return json({ ok: true });
}
