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

// WordBank の匿名利用統計・エラー情報を受け取る Pages Function（書き込み専用）。
//
// 契約:
//   POST /api/telemetry  body: { events: [{ kind, name, detail?, count? }], appRev? }
//        -> 200 { ok: true }
//   その他のメソッド     -> 405
//
// 読み取り用エンドポイントは意図的に作らない。保存行にはIP・UAを含めず、
// 開発者が D1 の SQL を直接実行した場合だけ閲覧できる。

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

// 最大20件すべてが日本語・絵文字でも契約上の文字数を受け入れられる上限。
const MAX_RAW_BODY = 80_000;
const MAX_EVENTS = 20;
const MAX_NAME = 120;
const MAX_DETAIL = 600;
const MAX_APP_REV = 40;
const KINDS = new Set(["usage", "error"]);
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 24 * 60 * 60 * 1000;
// wv_ はAIキー暗号化同期のvault key。封筒の復号鍵そのものなので、
// 万一エラー文へ混ざっても保存・表示されないよう伏せる対象に含める。
// wa_ はアカウントID。
// sk- も同じ置換で処理し、API キーの途中に wk_ 等が現れてもキー全体を伏せる。
const SECRET_PATTERN = /w(s|k|r|v|a)?_[0-9a-f]{16,}|(?<![\w.-])sk-[a-z0-9_-]{16,}(?![\w-]|\.\w)|(?<=\bkey=)sk-[a-z0-9_-]{16,}/gi;
// トークンは `{"accountId":` を base64url にした固定の頭（eyJhY2NvdW50SWQi）＋"."＋43 文字の HMAC。
const ACCOUNT_TOKEN_PATTERN = /eyJhY2NvdW50SWQi[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{43}/g;
// challenge はちょうど 43 文字の base64url。メールのローカル部・ドメイン・URL の一部は除くため前後の文字を見る。
const CHALLENGE_PATTERN = /(^|[^A-Za-z0-9_.@/+-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_.@/+-])/g;
// 終端に日本語の句読点・閉じ括弧も含める。日本語には単語間の空白が無いため、
// 空白だけを終端にするとエラー文の後半まで丸ごと消える（feedback.js と同じ理由）。
const URL_TERMINATORS = "\\s、。，．！？」』）】〕〉》・…";
const URL_QUERY_PATTERN = new RegExp(
  `\\b(https?://[^${URL_TERMINATORS}?#]+)\\?[^#${URL_TERMINATORS}]*`,
  "gi",
);
// 文字列や行の先頭に置かれた `w=` も伏せる。貼り付け欄が受け付ける wordsnap= と syncId= も同じ扱い（feedback.js と揃える）。
const W_QUERY_PATTERN = new RegExp(
  `(^|[?&\\s\\p{Ps}\\p{Pi}<"'\\x60])((?:w|wordsnap|syncId)=)` +
  // w="key" のように値だけを引用した場合も、開き引用符を残して値を伏せる。
  `(["'\\x60](?=[a-z0-9_-]))?[^&#${URL_TERMINATORS}\\p{Pe}\\p{Pf}>"'\\x60]*`,
  "gimu",
);
// ローカル部の途中から再照合しない。引用符内のエスケープも一組として読み飛ばす。
const EMAIL_ATOM = /[\p{L}\p{M}\p{N}\p{So}\p{Sk}\u200d.!#$%&'*+/=?^_`{|}~-]/u.source;
// 最初の区切りを後続ラベルでも使い、example.com の後の和文の句点は残す。
const EMAIL_DOMAIN = /[\p{L}\p{M}\p{N}-]+(?<dot>[.。．｡])(?:[\p{L}\p{M}\p{N}-]+\k<dot>)*(?:xn--[a-z0-9-]+|[\p{L}\p{M}]{2,})(?![\p{L}\p{M}\p{N}-])/u.source;
const STACK_LOCATION = /[\p{L}\p{M}\p{N}_.-]+\.(?:[cm]?[jt]sx?|html?|vue|svelte):\d/u.source;
const EMAIL_PATTERN = new RegExp(
  String.raw`\\["\\]|("(?:[^"\\\r\n]|\\[^\r\n])+"|(?<!${EMAIL_ATOM})${EMAIL_ATOM}+)@(?!${STACK_LOCATION})${EMAIL_DOMAIN}`, "giu",
);
const WORDBANK_PRERELEASE = /(?:^|=)wordbank@\d+\.\d+\.\d+-[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i;
const BEARER_PATTERN = /\b(Bearer[ \t]+["']?)[a-z0-9._~+/-]+=*/gi;
// 単独の長い16進値と、末尾にパディングがある長いBase64値に絞る。
// パス・ファイル名の一部や、英数字だけの一般の関数名は残す。
const HEX_PATTERN = /(?<![\w.@/+\-])[a-f0-9]{32,}(?![\w@/+\-]|\.\w)/gi;
const PADDED_BASE64_PATTERN = /(?<![\w.@/+\-])[a-z0-9+/]{42,}={1,2}(?![\w@/+=-]|\.\w)/gi;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...HEADERS, ...extraHeaders },
  });
}

// 表示に不要な制御文字を落とす。タブ・改行・復帰はstackの可読性のため残す。
function cleanText(value) {
  if (typeof value !== "string") return "";
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code >= 0x7f && code <= 0x9f) continue;
    out += ch;
  }
  return out;
}

// URLのクエリを先に落とし、メールや認証情報は断片に分かれる前に丸ごと伏せる。
function redactSecrets(value) {
  return String(value || "")
    .replace(URL_QUERY_PATTERN, "$1?[redacted]")
    .replace(W_QUERY_PATTERN, "$1$2$3[redacted]")
    .replace(EMAIL_PATTERN, (match, local) => {
      if (!local || WORDBANK_PRERELEASE.test(match)) return match;
      return "[email]";
    })
    .replace(BEARER_PATTERN, "$1[redacted]")
    .replace(SECRET_PATTERN, "[redacted]")
    // Gemini と Groq の API キー
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/gsk_[0-9A-Za-z]{20,}/g, "[redacted]")
    .replace(ACCOUNT_TOKEN_PATTERN, "[redacted]")
    .replace(PADDED_BASE64_PATTERN, "[redacted]")
    .replace(HEX_PATTERN, "[redacted]")
    .replace(CHALLENGE_PATTERN, "$1[redacted]");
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
        // 読み取り中断の失敗は無視し、上限超過として処理を終える。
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

// 匿名統計の保持期限。障害の傾向を追うには十分な長さを取る。
// これより短くしても得られる容量はわずかで、失う情報のほうが大きい。
export const TELEMETRY_TTL_MS = 180 * 24 * 60 * 60 * 1000;

// 1回の掃除で消す上限。無制限の DELETE にしてはいけない:
//   - D1 は1クエリ30秒の上限がある。溜まった行が多いと届きうる
//   - D1 はDB単位で逐次処理するので、長い DELETE の間は通常の INSERT も待たされる
// 期限切れは日々わずかしか増えないので、この上限で足りる。
// 溜まっている場合も、窓が明けるたびに少しずつ減っていく。
export const TELEMETRY_PRUNE_LIMIT = 500;

/**
 * 保持期限を過ぎた匿名統計を落とす。
 *
 * 呼ぶのはレート制限の窓が明けたときだけ＝1IPにつき高々1日1回。
 * 失敗しても握り潰す。統計の掃除が原因で統計の保存や応答を落とさない。
 *
 * **対象は telemetry のみ。** states / rooms（進捗の控えと引き継ぎ）と
 * feedback（利用者が書いた要望）には触れない。
 */
export async function pruneOldTelemetry(db, now) {
  try {
    await db
      .prepare(
        `DELETE FROM telemetry WHERE id IN (
           SELECT id FROM telemetry WHERE created_at <= ? ORDER BY created_at LIMIT ?
         )`,
      )
      .bind(now - TELEMETRY_TTL_MS, TELEMETRY_PRUNE_LIMIT)
      .run();
  } catch {
    // 掃除の失敗は握り潰す（次に窓が明けた誰かが再試行する）。
    //
    // 注: 現在の呼び出し元（consumeTelemetryRateLimit）も外側で catch しているため、
    // この try/catch を外しても応答は変わらず、**テストでは差が出ない**
    // （変異テストで確認済み）。冗長だが、呼び出し元が変わっても
    // 「掃除は何も壊さない」が局所で保証されるように残してある。
  }
}

// wordsnap-state.js の固定窓レート制限と同じ方式。補助テーブルが無い場合や
// 一時的なD1障害では、匿名統計の保存を優先してfail-openにする。
async function consumeTelemetryRateLimit(db, request) {
  const ip = rateLimitClientKey(request.headers.get("CF-Connecting-IP"));
  const rateLimitKey = `telemetry:${ip}`;
  const now = Date.now();
  try {
    const current = await db
      .prepare("SELECT window_start, count FROM rate_limits WHERE rl_key = ?")
      .bind(rateLimitKey)
      .first();
    const expired = !current || now >= Number(current.window_start) + RATE_WINDOW_MS;
    if (!expired && Number(current.count) >= RATE_LIMIT) return true;

    const expiryCutoff = now - RATE_WINDOW_MS;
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
      .bind(
        rateLimitKey,
        now,
        expiryCutoff,
        expiryCutoff,
        expiryCutoff,
        RATE_LIMIT,
      )
      .run();
    // 窓が明けた行はもう上限判定に使われないが、IP単位のキーなので放置すると
    // 行が増え続ける（IPv6は端末側で無尽蔵に変えられるため、意図的に膨らませられる）。
    // 掃除するのは自分の窓が明けたときだけ＝IPごとに高々1窓に1回。
    if (expired) {
      try {
        await db
          // LIKE は主キー索引を使えず全表を読むので、接頭辞の範囲（':' の次は ';'）で絞る。
      .prepare("DELETE FROM rate_limits WHERE rl_key >= 'telemetry:' AND rl_key < 'telemetry;' AND window_start <= ?")
          .bind(expiryCutoff)
          .run();
      } catch {
        // 掃除の失敗は握り潰す（次に窓が明けた誰かが再試行する）。
      }
      // 匿名統計そのものにも保持期限を入れる。ここは追記しかしないテーブルなので、
      // 放置すると利用者数×利用頻度で増え続ける（上限は 1IPあたり 60req×20件/日）。
      // 利用者2名なら数十年先の話だが、50名で年2GB、1000名なら数週間で無料枠に届く。
      //
      // 消すのは「いつ何回起きたか」の集計値だけで、学習の進捗とは無関係。
      // 進捗の控えは states / rooms にあり、そちらには一切触れない
      //（休眠を理由に消すと、久しぶりに再開する人の復元経路を壊す）。
      await pruneOldTelemetry(db, now);
    }
    return Number(result?.meta?.changes) === 0;
  } catch {
    return false;
  }
}

function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (!Array.isArray(payload.events) || payload.events.length > MAX_EVENTS) return null;

  const rawAppRev = payload.appRev === undefined ? "" : payload.appRev;
  if (typeof rawAppRev !== "string") return null;
  const appRev = cleanText(rawAppRev).trim();
  if (appRev.length > MAX_APP_REV) return null;

  const events = [];
  for (const rawEvent of payload.events) {
    if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) return null;
    if (!KINDS.has(rawEvent.kind)) return null;

    if (typeof rawEvent.name !== "string") return null;
    const name = cleanText(rawEvent.name).trim();
    if (name.length < 1 || name.length > MAX_NAME) return null;

    const rawDetail = rawEvent.detail === undefined ? "" : rawEvent.detail;
    if (typeof rawDetail !== "string") return null;
    const detail = cleanText(rawDetail);
    if (detail.length > MAX_DETAIL) return null;

    const count = rawEvent.count === undefined ? 1 : rawEvent.count;
    if (!Number.isInteger(count) || count < 1 || count > 1000) return null;

    events.push({
      kind: rawEvent.kind,
      name: redactSecrets(name),
      detail: redactSecrets(detail),
      count,
    });
  }

  return { events, appRev: redactSecrets(appRev) };
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method !== "POST") {
    return json({ error: "method not allowed" }, 405, { allow: "POST" });
  }

  if (!isJsonContentType(request.headers.get("content-type"))) {
    return json({ error: "unsupported media type" }, 415);
  }

  if (!isSameOriginRequest(request)) {
    return json({ error: "cross-site request" }, 403);
  }

  if (!env || !env.DB) {
    return json({ error: "storage unavailable" }, 503);
  }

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

  const validated = validatePayload(payload);
  if (!validated) return json({ error: "invalid events" }, 400);

  if (await consumeTelemetryRateLimit(env.DB, request)) {
    return json({ error: "rate limited", code: "rate-limited" }, 429);
  }

  const createdAt = Date.now();
  try {
    if (validated.events.length > 0) {
      const statements = validated.events.map((event) => (
        env.DB
          .prepare(
            "INSERT INTO telemetry (kind, name, detail, count, app_rev, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .bind(
            event.kind,
            event.name,
            event.detail,
            event.count,
            validated.appRev,
            createdAt,
          )
      ));
      await env.DB.batch(statements);
    }
  } catch (error) {
    const missingTable = /no such table/i.test(String(error && error.message));
    return json(
      { error: missingTable ? "storage unavailable" : "could not save" },
      missingTable ? 503 : 500,
    );
  }

  return json({ ok: true });
}
