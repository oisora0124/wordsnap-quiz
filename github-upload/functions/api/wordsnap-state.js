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

// WordBank の保存データを Cloudflare D1（SQLite・強整合）に保管する Pages Function。
// 契約（旧 Netlify Functions + Blobs 版と同じもの。Netlify版は停止済みのため削除した）：
//
//   GET  /api/wordsnap-state?sync=KEY        -> { syncId, state, stateRev, updatedAt }
//   PUT  /api/wordsnap-state?sync=KEY  body: { baseRev, state }
//        または圧縮形式 body: { baseRev, stateGz: "<base64>", format: "gzip-base64" }
//        baseRev が最新と一致 -> 保存して { ok, syncId, stateRev, updatedAt }
//        一致しない          -> 409 { error, syncId, state, stateRev, updatedAt }
//
// 【圧縮対応】単語1万語規模だと state の生JSONが 4MB（bodyの上限）や
// D1 の1行約2MB制限を超えて保存できなくなる。そこで:
//   - クライアントは gzip+base64 で送れる（旧クライアントのプレーン state も従来どおり受理）
//   - D1 へは常に gzip+base64 を {"__gz":"<base64>"} というマーカーJSONで保存する
//     （スキーマ変更なし。既存のプレーンJSON行も読み出し時にそのまま解釈できる）
//   - GET / 409 の応答は保存形式に関わらず「解凍済みのプレーン state」を返す＝契約は不変
//
// D1 を使う最大の利点: SQLite の1文の UPDATE ... WHERE rev=? が原子的な
// Compare-And-Swap になるので、「サーバー同時PUTの競合」を追加ロジックなしで防げる
// （Blobs の eventual consistency と手動 rev 比較で起きていた上書き事故が構造的に消える）。
//
// 必要な準備（Cloudflare ダッシュボード/wrangler で1回だけ）:
//   1. D1 データベースを作成（例: wordbank）
//   2. schema.sql を適用（states テーブル作成）
//   3. Pages プロジェクトの Functions バインディングで、変数名 DB に上記 D1 を割り当てる

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

// bodyの上限は従来どおり4MB（gzip後のstateはこの中に余裕で収まる）
const MAX_RAW_BODY = 4_000_000;
// クライアントのインポート上限（8MB・5万語）に、学習履歴やメタデータ分の
// 十分な余裕を加えた24MBを解凍上限とし、正規stateを保ちつつ解凍爆弾を防ぐ。
const MAX_INFLATED_JSON = 24_000_000;
// 正規データの上限（5万語）より余裕を持たせ、異常な件数だけを拒否する。
const MAX_STATE_WORDS = 60_000;
const MAX_STATE_DECKS = 2_000;
// 現行クライアントは1.8MBで送信を止める。サーバーではD1保存上限と同じ
// 1.9MBを受信上限にして、巨大なbase64をデコード・解凍する前に拒否する。
// 旧クライアントのプレーンstate受信には影響しない。
const MAX_INCOMING_BASE64 = 1_900_000;
// D1 は1行あたり約2MBの制限があるため、保存する base64 はその手前で拒否する
const MAX_STORED_BASE64 = 1_900_000;
// サーバーが認識している最新の learning スキーマ版。新しい learning スキーマを
// リリースするたびに +1 する。これ未満の版で来た PUT だけ、保存済みより低い版
// （＝未知フィールドを落とすダウングレード）でないかを確認する。最新版クライアントは
// 追加の read/decompress 無しで通過するため、通常 PUT のコストは変わらない。
const HIGHEST_LEARNING_VERSION = 1;
// D1 無料枠の上限（500MB）の手前で新しい部屋だけを断り、既存の部屋の保存を続けられるようにする。
const STORAGE_FULL_BYTES = 400 * 1024 * 1024;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...HEADERS, ...extraHeaders },
  });
}

function methodNotAllowed() {
  return json({ error: "method not allowed" }, 405, { allow: "GET, PUT" });
}

// クロスサイトからの書き込みを止める二重目の防御。
// POSTでは主要ブラウザが必ず Origin を送るため、付いていて自分のオリジンと
// 違えば拒否する。Origin が無いクライアント（curl等の非ブラウザ）は
// CSRFの担い手にならないので通す。Sec-Fetch-Site は付いていれば併せて見る。
export function isSameOriginRequest(request) {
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

// body をストリームで読み、上限バイトを超えた時点で打ち切る。Content-Length が
// 不明なchunked送信でも、全量をメモリへ載せる前に拒否できる。
export async function readBodyCapped(request, maxBytes) {
  if (!request.body) {
    const text = await request.text();
    if (text.length > maxBytes) {
      const error = new Error("body too large");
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
        // 中断失敗は無視（例外で処理自体は打ち切られる）
      }
      const error = new Error("body too large");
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

// キーは英数字・ハイフン・アンダーバーのみ、最大64文字（Netlify版 cleanSyncId と同一仕様）
function cleanSyncId(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 64);
}

// base64 → gzip解凍 → JSON文字列。壊れたbase64/gzipは例外（呼び出し側で400系に変換）。
// 解凍後サイズが上限を超えたら sizeExceeded 印付きの例外で中断する（解凍爆弾対策）。
// 受信したデータは strict で不正な UTF-8 も例外にする（届いたまま保存するため）。保存済みは従来どおり読む。
async function gunzipBase64ToText(base64, strict = false) {
  const binary = atob(base64); // 不正なbase64はここで例外
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read(); // 不正なgzipはここで例外
    if (done) break;
    total += value.byteLength;
    if (total > MAX_INFLATED_JSON) {
      try {
        await reader.cancel();
      } catch {
        // 中断失敗は無視（例外で処理自体は打ち切られる）
      }
      const error = new Error("展開したデータが大きすぎます。");
      error.sizeExceeded = true;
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
  return new TextDecoder("utf-8", { fatal: strict }).decode(merged);
}

// サイズ確認に使ったUTF-8バイト列をそのまま圧縮し、D1保存用のbase64にする。
async function gzipBytesToBase64(stateBytes) {
  const stream = new Blob([stateBytes]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  const CHUNK = 0x8000; // String.fromCharcodeの引数上限対策で分割
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// 届いた gzip を作り直さず保存できるのは、中身が保存する JSON と同じで、base64 の表記ゆれも余分な末尾もないときだけ。
function canStoreAsReceived(base64, inflated, stateJson, byteLength) {
  if (inflated !== stateJson || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return false;
  // gzip の末尾4バイトは展開後の長さ。末尾に余分なデータや中身のある別の gzip が付くと合わなくなる（前に付いた空の gzip は見分けない）。
  const size = [...atob(base64.slice(-8)).slice(-4)].reduce((sum, c, i) => sum + c.charCodeAt(0) * 256 ** i, 0);
  return size === byteLength;
}

function validStateShape(value) {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Array.isArray(value.words) &&
    Array.isArray(value.decks),
  );
}

// DBの1行を読み、stateを「解凍済みプレーン」で返す。
// 保存形式は2通りを受理する（後方互換）:
//   新: {"__gz":"<base64>"} マーカー → 解凍してJSONパース
//   旧: プレーンなstate JSONそのまま → そのまま採用
async function decodeStoredState(storedState) {
  let state = storedState ? JSON.parse(storedState) : null;
  if (state && typeof state === "object" && !Array.isArray(state) && typeof state.__gz === "string") {
    state = JSON.parse(await gunzipBase64ToText(state.__gz));
  }
  if (!validStateShape(state)) throw new Error("stored state has an invalid shape");
  return state;
}

async function readRow(db, syncId, includeState = true) {
  const row = await db
    .prepare(includeState
      ? "SELECT state, rev, updatedAt FROM states WHERE key = ?"
      : "SELECT rev, updatedAt FROM states WHERE key = ?")
    .bind(syncId)
    .first();
  if (!row) return { state: null, rev: 0, updatedAt: 0, corrupt: false };
  let state = null;
  let corrupt = false;
  if (includeState) {
    try {
      state = await decodeStoredState(row.state);
    } catch {
      // null（新規キー）と破損行を区別する。破損を空状態として200で返すと、
      // 新しい端末が「リモートは空」と判断して空データを自動送信し、復旧不能になる。
      state = null;
      corrupt = true;
    }
  }
  return { state, rev: Number(row.rev) || 0, updatedAt: Number(row.updatedAt) || 0, corrupt };
}

// 履歴テーブルは後から追加されるため、未マイグレーション環境でも主同期を止めない。
// 保存・整理はそれぞれ独立した best-effort とし、履歴側の障害を通常PUTへ伝播させない。
async function archiveRevision(db, key, rev, storedState, reason, logFailure = false) {
  try {
    await db
      .prepare(
        "INSERT OR IGNORE INTO state_revisions (key, rev, state, created_at, reason) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(key, rev, storedState, Date.now(), reason)
      .run();
  } catch (error) {
    // 履歴は復元用の補助データであり、主書き込みの成功を取り消してはならない。
    if (logFailure) {
      console.error("強制上書き後の履歴保存に失敗しました。", error);
    }
  }
}

async function pruneRevisions(db, key) {
  try {
    const firstDailyUtcDay = Math.floor(Date.now() / 86400000) - 6;
    await db
      .prepare(
        `DELETE FROM state_revisions
         WHERE key = ? AND rev NOT IN (
           SELECT rev FROM (
             SELECT rev FROM state_revisions WHERE key = ? ORDER BY rev DESC LIMIT 5
           )
           UNION
           SELECT MAX(daily_row.rev) AS rev
           FROM state_revisions AS daily_row
           INNER JOIN (
             SELECT CAST(created_at / 86400000 AS INTEGER) AS utc_day, MAX(created_at) AS latest_at
             FROM state_revisions
             WHERE key = ? AND CAST(created_at / 86400000 AS INTEGER) >= ?
             GROUP BY utc_day
           ) AS daily
             ON CAST(daily_row.created_at / 86400000 AS INTEGER) = daily.utc_day
            AND daily_row.created_at = daily.latest_at
           WHERE daily_row.key = ?
           GROUP BY daily.utc_day
         )`,
      )
      .bind(key, key, key, firstDailyUtcDay, key)
      .run();
  } catch {
    // 整理に失敗しても同期APIの可用性と、すでにコミット済みの主データを優先する。
  }
}

async function listRevisions(db, key) {
  try {
    const result = await db
      .prepare(
        "SELECT rev, created_at AS createdAt, reason FROM state_revisions WHERE key = ? ORDER BY created_at DESC",
      )
      .bind(key)
      .all();
    return (result.results || []).map((row) => ({
      rev: Number(row.rev),
      createdAt: Number(row.createdAt),
      reason: row.reason,
    }));
  } catch {
    // テーブル未作成を含む履歴参照失敗は、空の履歴として安全に縮退する。
    return [];
  }
}

async function readRevision(db, key, rev) {
  try {
    const row = await db
      .prepare("SELECT state, rev, created_at FROM state_revisions WHERE key = ? AND rev = ?")
      .bind(key, rev)
      .first();
    if (!row) return null;
    return {
      state: await decodeStoredState(row.state),
      rev: Number(row.rev),
      updatedAt: Number(row.updatedAt) || Number(row.created_at) || 0,
    };
  } catch {
    // 履歴テーブル不在や破損履歴は主データへ波及させず、存在しない版として扱う。
    return null;
  }
}

const ROOM_ID_PATTERN = /^wr_[0-9a-f]{32}$/;
const ROOM_SECRET_PATTERN = /^wk_[0-9a-f]{60}$/;
const AUTH_DOMAIN = "wordsnap-sync-auth-v2\0";
const DUMMY_ROOM_ID = `wr_${"0".repeat(32)}`;
const DUMMY_ROOM_SECRET = `wk_${"0".repeat(60)}`;
const DUMMY_AUTH_HASH = "0".repeat(64);
const CREATE_BATCH_RETRIES = 3;
const V2_RATE_LIMITS = {
  "v2-create": { limit: 10, windowMs: 60 * 60 * 1000 },
  "v2-upgrade": { limit: 20, windowMs: 60 * 60 * 1000 },
  "v2-auth-fail": { limit: 30, windowMs: 10 * 60 * 1000 },
  // 旧同期の「新しいキーで行を作る」操作。既に行がある既存利用者はこの枠を通らないため、
  // 制限を掛けても現在の同期は一切変わらない。無制限だと、形式を満たす任意のIDを
  // 送りつけるだけで states の行をいくらでも増やせる（容量と費用の一方的な消費）。
  // 枠はV2の新規発行（10件/時）と同じ。新規利用者が作る行は1つなので実用上当たらない。
  "legacy-create": { limit: 10, windowMs: 60 * 60 * 1000 },
};

function v2Unavailable() {
  return json({ error: "sync v2 unavailable" }, 503);
}

// Phase 2 段階5-2: 新規ユーザーへのV2自動発行だけを止める独立スイッチ。
// クライアントはこれを受けたら無言でlegacyへ倒す。そのため拒否は
//   ・恒常的（再試行しても結果が変わらない）
//   ・5xx障害と機械的に区別できる（区別できないと再試行ループやpending滞留になる）
// である必要がある。503（＝障害と同じ形）にしてはいけない。
function v2NativeDefaultDisabled() {
  return json({ error: "native default disabled", code: "native-default-disabled" }, 403);
}

function v2RateLimited() {
  return json({ error: "短時間に操作が集中したため制限中です。しばらくしてからお試しください。", code: "rate-limited" }, 429);
}

function storageUnavailable() {
  return json({ error: "サーバーの保存領域を使えません。時間をおいてお試しください。", code: "storage-unavailable" }, 500);
}

// 端末側は 507 を自動再送しない。
function storageFull() {
  return json({ error: "サーバーの保存領域がいっぱいのため、新しい同期を始められません。単語はこの端末に保存されています。", code: "storage-full" }, 507);
}

// usage を渡すと、書き込み結果の DB サイズから usage.full を返す（size_after が無い環境では通す）。
async function consumeV2RateLimit(db, request, operation, usage) {
  const rule = V2_RATE_LIMITS[operation];
  const ip = rateLimitClientKey(request.headers.get("CF-Connecting-IP"));
  const rateLimitKey = `${operation}:${ip}`;
  const now = Date.now();
  try {
    const current = await db
      .prepare("SELECT window_start, count FROM rate_limits WHERE rl_key = ?")
      .bind(rateLimitKey)
      .first();
    const expired = !current || now >= Number(current.window_start) + rule.windowMs;
    if (!expired && Number(current.count) >= rule.limit) return true;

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
      .bind(rateLimitKey, now, expiryCutoff, expiryCutoff, expiryCutoff, rule.limit)
      .run();
    if (usage) usage.full = Number(result?.meta?.size_after) >= STORAGE_FULL_BYTES;
    // 窓が明けた行はもう上限判定に使われないが、IP単位のキーなので放置すると
    // 行が増え続ける（IPv6は端末側で無尽蔵に変えられるため、意図的に膨らませられる）。
    // 掃除するのは自分の窓が明けたときだけ＝IPごとに高々1窓に1回で、
    // 通常のリクエストごとに全表を走査しない。失敗しても上限判定の結果は変えない。
    if (expired) {
      try {
        await db
          // LIKE は主キー索引を使えず全表を読むので、接頭辞の範囲（':' の次は ';'）で絞る。
          .prepare("DELETE FROM rate_limits WHERE rl_key >= ? AND rl_key < ? AND window_start <= ?")
          .bind(`${operation}:`, `${operation};`, expiryCutoff)
          .run();
      } catch {
        // 掃除の失敗は握り潰す（次に窓が明けた誰かが再試行する）。
      }
    }
    return Number(result?.meta?.changes) === 0;
  } catch {
    // 補助テーブル未作成や一時的なD1障害では、V2本来の処理を優先してfail-openにする。
    return false;
  }
}

async function v2AuthFailure(db, request) {
  if (await consumeV2RateLimit(db, request, "v2-auth-fail")) return v2RateLimited();
  return json({ error: "保存先を確認できませんでした。" }, 403);
}

function parseAuthKeyRing(raw) {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const seenKids = new Set();
    const encoder = new TextEncoder();
    const ring = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      if (typeof entry.kid !== "string" || entry.kid === "" || seenKids.has(entry.kid)) return null;
      if (typeof entry.secret !== "string" || encoder.encode(entry.secret).byteLength < 32) return null;
      seenKids.add(entry.kid);
      ring.push({ kid: entry.kid, secret: entry.secret });
    }
    return ring;
  } catch {
    return null;
  }
}

function bytesToHex(bytes) {
  let result = "";
  for (const byte of bytes) result += byte.toString(16).padStart(2, "0");
  return result;
}

function hexToFixedBytes(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function authHmacHex(keySecret, roomId, roomSecret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(keySecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const input = encoder.encode(`${AUTH_DOMAIN}${roomId}\0${roomSecret}`);
  const digest = await crypto.subtle.sign("HMAC", key, input);
  return bytesToHex(new Uint8Array(digest));
}

async function updateAuthHashLazily(db, room, currentKey, roomId, roomSecret) {
  const currentHash = await authHmacHex(currentKey.secret, roomId, roomSecret);
  try {
    await db
      .prepare(
        "UPDATE rooms SET auth_hash = ?, auth_kid = ? WHERE room_id = ? AND auth_hash = ? AND auth_kid = ?",
      )
      .bind(currentHash, currentKey.kid, room.room_id, room.auth_hash, room.auth_kid)
      .run();
  } catch {
    // 再ハッシュ失敗で既存roomを締め出さず、次回認可時に再試行する。
  }
}

async function verifyRoomSecret(db, room, roomId, roomSecret, keyRing) {
  const storedBytes = hexToFixedBytes(room ? room.auth_hash : DUMMY_AUTH_HASH);
  let matchedIndex = -1;
  for (let index = 0; index < keyRing.length; index += 1) {
    const candidateHash = await authHmacHex(keyRing[index].secret, roomId, roomSecret);
    const candidateBytes = hexToFixedBytes(candidateHash);
    if (
      storedBytes
      && candidateBytes
      && crypto.subtle.timingSafeEqual(storedBytes, candidateBytes)
      && matchedIndex < 0
    ) {
      matchedIndex = index;
    }
  }
  if (!room || !storedBytes || matchedIndex < 0) return false;
  if (matchedIndex !== 0 || room.auth_kid !== keyRing[0].kid) {
    await updateAuthHashLazily(db, room, keyRing[0], roomId, roomSecret);
  }
  return true;
}

async function rejectInvalidV2Credential(db, request, keyRing) {
  await verifyRoomSecret(null, null, DUMMY_ROOM_ID, DUMMY_ROOM_SECRET, keyRing);
  return v2AuthFailure(db, request);
}

async function selectRoomById(db, roomId) {
  return db
    .prepare(
      "SELECT room_id, state_key, auth_hash, auth_kid, created_at, upgraded_from_legacy FROM rooms WHERE room_id = ?",
    )
    .bind(roomId)
    .first();
}

async function selectRoomByStateKey(db, stateKey) {
  return db
    .prepare(
      "SELECT room_id, state_key, auth_hash, auth_kid, created_at, upgraded_from_legacy FROM rooms WHERE state_key = ?",
    )
    .bind(stateKey)
    .first();
}

function randomStateKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `v2:${bytesToHex(bytes)}`;
}

async function parseCreateState(request) {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_RAW_BODY) {
    return { response: json({ error: "送るデータが大きすぎます。" }, 413) };
  }
  let raw = "";
  try {
    raw = await readBodyCapped(request, MAX_RAW_BODY);
  } catch (error) {
    if (error && error.tooLarge) return { response: json({ error: "送るデータが大きすぎます。" }, 413) };
    return { response: json({ error: "unreadable body" }, 400) };
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return { response: json({ error: "invalid json" }, 400) };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { response: json({ error: "invalid body" }, 400) };
  }
  if (body.baseRev != null && (!Number.isSafeInteger(body.baseRev) || body.baseRev < 0)) {
    return { response: json({ error: "invalid baseRev" }, 400) };
  }

  let state;
  let inflated;
  if (body.format === "gzip-base64" && typeof body.stateGz === "string") {
    if (body.stateGz.length > MAX_INCOMING_BASE64) {
      return { response: json({ error: "圧縮したデータが大きすぎます。" }, 413) };
    }
    try {
      inflated = await gunzipBase64ToText(body.stateGz, true);
      state = JSON.parse(inflated);
    } catch (error) {
      if (error && error.sizeExceeded) {
        return { response: json({ error: "展開したデータが大きすぎます。" }, 413) };
      }
      return { response: json({ error: "invalid compressed state" }, 400) };
    }
  } else {
    state = body.state;
  }
  if (!validStateShape(state)) return { response: json({ error: "invalid state" }, 422) };
  if (state.words.length > MAX_STATE_WORDS || state.decks.length > MAX_STATE_DECKS) {
    return { response: json({ error: "保存するデータが大きすぎます。" }, 413) };
  }

  // UTF-8 のバイト数は文字数以上になる。文字数で超えていれば、変換用のバッファを確保する前に断る。
  const stateJson = JSON.stringify(state);
  if (stateJson.length > MAX_INFLATED_JSON) {
    return { response: json({ error: "保存するデータが大きすぎます。" }, 413) };
  }
  const stateBytes = new TextEncoder().encode(stateJson);
  if (stateBytes.byteLength > MAX_INFLATED_JSON) {
    return { response: json({ error: "保存するデータが大きすぎます。" }, 413) };
  }
  const storedBase64 = inflated !== undefined && canStoreAsReceived(body.stateGz, inflated, stateJson, stateBytes.byteLength)
    ? body.stateGz
    : await gzipBytesToBase64(stateBytes);
  if (storedBase64.length > MAX_STORED_BASE64) {
    return { response: json({ error: "保存するデータが大きすぎます。" }, 413) };
  }
  return { storedJson: JSON.stringify({ __gz: storedBase64 }) };
}

async function createV2Room(request, env, roomId, roomSecret, keyRing, usage) {
  if (env.SYNC_V2_ENABLED !== "1") return v2Unavailable();
  if (request.method !== "PUT") return methodNotAllowed();

  const existing = await selectRoomById(env.DB, roomId);
  if (existing) {
    if (!(await verifyRoomSecret(env.DB, existing, roomId, roomSecret, keyRing))) {
      return v2AuthFailure(env.DB, request);
    }
    const current = await readRow(env.DB, existing.state_key, false);
    return json({ ok: true, syncId: roomId, stateRev: current.rev });
  }

  // 既にある部屋の確認（上）は、容量がいっぱいでも通す。
  if (usage.full) return storageFull();

  const parsed = await parseCreateState(request);
  if (parsed.response) return parsed.response;
  const currentKey = keyRing[0];
  const authHash = await authHmacHex(currentKey.secret, roomId, roomSecret);

  for (let attempt = 0; attempt < CREATE_BATCH_RETRIES; attempt += 1) {
    const stateKey = randomStateKey();
    const now = Date.now();
    try {
      await env.DB.batch([
        env.DB
          .prepare("INSERT INTO states (key, state, rev, updatedAt) VALUES (?, ?, 1, ?)")
          .bind(stateKey, parsed.storedJson, now),
        env.DB
          .prepare(
            "INSERT INTO rooms (room_id, state_key, auth_hash, auth_kid, created_at, upgraded_from_legacy) VALUES (?, ?, ?, ?, ?, 0)",
          )
          .bind(roomId, stateKey, authHash, currentKey.kid, now),
      ]);
      await archiveRevision(env.DB, stateKey, 1, parsed.storedJson, "update");
      return json({ ok: true, syncId: roomId, stateRev: 1, updatedAt: now });
    } catch {
      const racedRoom = await selectRoomById(env.DB, roomId);
      if (racedRoom) {
        if (!(await verifyRoomSecret(env.DB, racedRoom, roomId, roomSecret, keyRing))) {
          return v2AuthFailure(env.DB, request);
        }
        const current = await readRow(env.DB, racedRoom.state_key, false);
        return json({ ok: true, syncId: roomId, stateRev: current.rev });
      }
      // stateKey衝突なら新しい代理キーで再試行する。rooms失敗時はD1 batchがstatesも戻す。
    }
  }
  return storageUnavailable();
}

function stateKeyBindIndexes(sql) {
  const normalized = sql.replace(/\s+/g, " ").trim();
  if (/^UPDATE states SET /i.test(normalized)) return [2];
  if (/^DELETE FROM state_revisions /i.test(normalized)) return [0, 1, 2, 4];
  if (
    /^(SELECT .* FROM states |SELECT .* FROM state_revisions |INSERT .* INTO states |INSERT .* INTO state_revisions )/i
      .test(normalized)
  ) {
    return [0];
  }
  return [];
}

function bindStateKeyAlias(db, roomId, stateKey) {
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...args) {
          const mapped = [...args];
          for (const index of stateKeyBindIndexes(sql)) {
            if (mapped[index] === roomId) mapped[index] = stateKey;
          }
          return statement.bind(...mapped);
        },
      };
    },
  };
}

async function bodyHasBaseRevision(request) {
  try {
    const raw = await readBodyCapped(request.clone(), MAX_RAW_BODY);
    const body = JSON.parse(raw);
    return Boolean(
      body
      && typeof body === "object"
      && !Array.isArray(body)
      && body.baseRev !== undefined
      && body.baseRev !== null,
    );
  } catch {
    // 本体の入力エラーは既存PUTへ委ね、legacyと同じ400/413応答にする。
    return true;
  }
}

async function handleV2RoomRequest(context, url) {
  const { request, env } = context;
  const keyRing = parseAuthKeyRing(env.SYNC_AUTH_SECRETS);
  if (!keyRing) return v2Unavailable();
  if (url.searchParams.get("create") === "1" && env.SYNC_V2_ENABLED !== "1") {
    return v2Unavailable();
  }
  // 全体停止（SYNC_V2_ENABLED）を先に見る。全体が止まっているときに
  // native既定だけ通る抜け道を作らない。
  if (
    url.searchParams.get("create") === "1"
    && url.searchParams.get("native") === "1"
    && env.SYNC_V2_NATIVE_DEFAULT !== "1"
  ) {
    // レート上限を消費する前に返す。拒否のたびに枠を食うと、フラグを立てた直後に
    // 本来の利用者が429になる。
    return v2NativeDefaultDisabled();
  }
  const usage = {};
  // PUT 以外は作成できないので枠を使わない（他サイトの GET で訪問者の枠を使い切らせない）。
  if (
    url.searchParams.get("create") === "1"
    && request.method === "PUT"
    && await consumeV2RateLimit(env.DB, request, "v2-create", usage)
  ) {
    return v2RateLimited();
  }

  const roomId = url.searchParams.get("room");
  const roomSecret = request.headers.get("x-room-key");
  if (!ROOM_ID_PATTERN.test(roomId || "") || !ROOM_SECRET_PATTERN.test(roomSecret || "")) {
    return rejectInvalidV2Credential(env.DB, request, keyRing);
  }

  try {
    if (url.searchParams.get("create") === "1") {
      return await createV2Room(request, env, roomId, roomSecret, keyRing, usage);
    }
    if (request.method !== "GET" && request.method !== "PUT") return methodNotAllowed();

    const room = await selectRoomById(env.DB, roomId);
    if (!(await verifyRoomSecret(env.DB, room, roomId, roomSecret, keyRing))) {
      return v2AuthFailure(env.DB, request);
    }
    if (
      request.method === "PUT"
      && url.searchParams.get("force") !== "1"
      && !(await bodyHasBaseRevision(request))
    ) {
      return json({ error: "force required", code: "force_required" }, 422);
    }

    const forwardedUrl = new URL(request.url);
    forwardedUrl.searchParams.delete("room");
    forwardedUrl.searchParams.delete("create");
    forwardedUrl.searchParams.delete("force");
    forwardedUrl.searchParams.delete("op");
    forwardedUrl.searchParams.set("sync", roomId);
    const forwardedRequest = new Request(forwardedUrl, request);
    return await onRequest({
      ...context,
      request: forwardedRequest,
      env: { ...env, DB: bindStateKeyAlias(env.DB, roomId, room.state_key) },
    });
  } catch {
    return storageUnavailable();
  }
}

function upgradeConflict(code) {
  return json({ error: "conflict", code }, 409);
}

async function classifyExistingUpgrade(db, request, legacyKey, roomId, roomSecret, keyRing) {
  const byRoom = await selectRoomById(db, roomId);
  if (byRoom) {
    if (byRoom.state_key !== legacyKey) return upgradeConflict("room-taken");
    if (!(await verifyRoomSecret(db, byRoom, roomId, roomSecret, keyRing))) {
      return v2AuthFailure(db, request);
    }
    return json({ ok: true, syncId: roomId });
  }
  const byStateKey = await selectRoomByStateKey(db, legacyKey);
  if (byStateKey) return upgradeConflict("already-upgraded");
  return null;
}

async function handleV2UpgradeRequest(context, url) {
  const { request, env } = context;
  const keyRing = parseAuthKeyRing(env.SYNC_AUTH_SECRETS);
  if (!keyRing) return v2Unavailable();
  if (env.SYNC_V2_ENABLED !== "1") return v2Unavailable();
  if (request.method !== "PUT") return methodNotAllowed();
  if (await consumeV2RateLimit(env.DB, request, "v2-upgrade")) return v2RateLimited();

  const legacyKey = cleanSyncId(url.searchParams.get("sync"));
  if (!legacyKey) return json({ error: "sync id required" }, 400);

  let raw = "";
  try {
    raw = await readBodyCapped(request, MAX_RAW_BODY);
  } catch (error) {
    if (error && error.tooLarge) return json({ error: "送るデータが大きすぎます。" }, 413);
    return json({ error: "unreadable body" }, 400);
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const roomId = body && typeof body === "object" && !Array.isArray(body) ? body.roomId : null;
  const roomSecret = request.headers.get("x-room-key");
  if (!ROOM_ID_PATTERN.test(roomId || "") || !ROOM_SECRET_PATTERN.test(roomSecret || "")) {
    return rejectInvalidV2Credential(env.DB, request, keyRing);
  }

  try {
    const existing = await classifyExistingUpgrade(
      env.DB,
      request,
      legacyKey,
      roomId,
      roomSecret,
      keyRing,
    );
    if (existing) return existing;

    const currentKey = keyRing[0];
    const authHash = await authHmacHex(currentKey.secret, roomId, roomSecret);
    try {
      await env.DB
        .prepare(
          "INSERT INTO rooms (room_id, state_key, auth_hash, auth_kid, created_at, upgraded_from_legacy) VALUES (?, ?, ?, ?, ?, 1)",
        )
        .bind(roomId, legacyKey, authHash, currentKey.kid, Date.now())
        .run();
      return json({ ok: true, syncId: roomId });
    } catch {
      const raced = await classifyExistingUpgrade(
        env.DB,
        request,
        legacyKey,
        roomId,
        roomSecret,
        keyRing,
      );
      if (raced) return raced;
      return storageUnavailable();
    }
  } catch {
    return storageUnavailable();
  }
}

export async function onRequest(context) {
  try {
    return await handleStateRequest(context);
  } catch (error) {
    // Cloudflare の HTML エラーではなく JSON を返す。state やキーはログに出さない。
    console.error("同期の処理に失敗しました。", error?.message);
    return storageUnavailable();
  }
}

async function handleStateRequest(context) {
  const { request, env } = context;
  if (!env || !env.DB) {
    return storageUnavailable();
  }
  const url = new URL(request.url);
  if (url.searchParams.has("room")) return handleV2RoomRequest(context, url);
  if (url.searchParams.get("op") === "upgrade") return handleV2UpgradeRequest(context, url);
  const syncId = cleanSyncId(url.searchParams.get("sync"));
  if (!syncId) return json({ error: "sync id required" }, 400);

  // 未対応methodはD1へ触れる前に拒否する。攻撃的なPOST/DELETE等で
  // ポーリング相当の読み取り課金を発生させない（GET/PUTの契約は不変）。
  if (request.method !== "GET" && request.method !== "PUT") {
    return methodNotAllowed();
  }

  const db = env.DB;

  if (request.method === "GET") {
    if (url.searchParams.get("history") === "1") {
      return json({ syncId, revisions: await listRevisions(db, syncId) });
    }
    const revisionRaw = url.searchParams.get("revision");
    if (revisionRaw !== null) {
      const revision = Number(revisionRaw);
      const archived = Number.isInteger(revision) && revision > 0
        ? await readRevision(db, syncId, revision)
        : null;
      if (!archived) return json({ error: "revision not found", code: "no_such_revision" }, 404);
      return json({
        syncId,
        state: archived.state,
        stateRev: archived.rev,
        updatedAt: archived.updatedAt,
      });
    }
    // まずrevisionだけを読む。未変更ポーリングでは巨大stateの解凍が不要。
    const current = await readRow(db, syncId, false);
    const sinceRaw = url.searchParams.get("sinceRev");
    const sinceRev = sinceRaw !== null && sinceRaw !== "" ? Number(sinceRaw) : null;
    if (Number.isFinite(sinceRev) && sinceRev === current.rev) {
      return json({
        syncId,
        state: null,
        stateRev: current.rev,
        updatedAt: current.updatedAt,
        notModified: true,
      });
    }
    const latest = await readRow(db, syncId);
    if (latest.corrupt) {
      return json({ error: "保存データを読み取れません。空データでは上書きしていません。", code: "corrupt_state" }, 500);
    }
    return json({ syncId, state: latest.state, stateRev: latest.rev, updatedAt: latest.updatedAt });
  }

  if (request.method === "PUT") {
    // --- 入力検証（すべて「拒否する」方向のみ。正しいクライアントの動きは変えない） ---
    // Content-Lengthが分かる場合はbodyを読む前に弾き、不要なメモリ確保を避ける。
    // Transfer-Encoding等で不明な場合も、下の実測長チェックが必ず働く。
    const contentLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_RAW_BODY) {
      return json({ error: "送るデータが大きすぎます。" }, 413);
    }
    let raw = "";
    try {
      raw = await readBodyCapped(request, MAX_RAW_BODY);
    } catch (error) {
      if (error && error.tooLarge) return json({ error: "送るデータが大きすぎます。" }, 413);
      return json({ error: "unreadable body" }, 400);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ error: "invalid json" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "invalid body" }, 400);
    }
    if (body.baseRev != null && (!Number.isSafeInteger(body.baseRev) || body.baseRev < 0)) {
      return json({ error: "invalid baseRev" }, 400);
    }

    // --- state の取り出し：圧縮形式（新クライアント）とプレーン（旧クライアント）の両対応 ---
    let state;
    let inflated;
    if (body.format === "gzip-base64" && typeof body.stateGz === "string") {
      if (body.stateGz.length > MAX_INCOMING_BASE64) {
        return json({ error: "圧縮したデータが大きすぎます。" }, 413);
      }
      try {
        inflated = await gunzipBase64ToText(body.stateGz, true);
        state = JSON.parse(inflated);
      } catch (error) {
        if (error && error.sizeExceeded) return json({ error: "展開したデータが大きすぎます。" }, 413);
        return json({ error: "invalid compressed state" }, 400);
      }
    } else {
      state = body.state;
    }
    // 検証は解凍後のstateに対して行う（プレーン受信時も同一の検証）
    if (!validStateShape(state)) {
      return json({ error: "invalid state" }, 422);
    }
    if (state.words.length > MAX_STATE_WORDS || state.decks.length > MAX_STATE_DECKS) {
      return json({ error: "保存するデータが大きすぎます。" }, 413);
    }

    // 有効なPUTであることを確認してから初めてD1へ触れる。不正JSON・巨大body・
    // 壊れたgzipを大量送信されても、D1の読み取り課金を発生させない。
    const current = await readRow(db, syncId, false);

    // SRS対応stateを一度保存したキーへ、古い版のクライアントが未知フィールドを
    // 落としたstateを上書きするのを防ぐ。1.0.159 以前は版番号が同じ 1 でも trashPurges や
    // historyDaily を落とす。1.0.160 以降は trashPurges を必ず送るので、その有無で見分ける。
    // 1.8.0 以前が落とす deckDeletions と直した訳の時刻も、1.9.0 以降が必ず送る deckDeletions の有無で見分ける。
    // 最新版クライアントはこの分岐に入らないため、通常PUTでは巨大stateの追加read/decompressは発生しない。
    const incomingLearningVersion = Math.max(
      0,
      Math.floor(Number(state.learningSchemaVersion) || 0),
    );
    const hasTrashPurges = Object.hasOwn(state, "trashPurges");
    const hasCurrentFields = hasTrashPurges && Object.hasOwn(state, "deckDeletions");
    const hasHistoryDaily = (value) => Boolean(value?.words.some((word) => word?.historyDaily !== undefined));
    if (incomingLearningVersion < HIGHEST_LEARNING_VERSION || !hasCurrentFields) {
      const latest = await readRow(db, syncId);
      if (latest.corrupt) {
        return json({ error: "保存データを読み取れません。自動上書きを中止しました。", code: "corrupt_state" }, 500);
      }
      const storedLearningVersion = Math.max(
        0,
        Math.floor(Number(latest.state?.learningSchemaVersion) || 0),
      );
      // 一般化したダウングレード判定: 保存済みより低い版なら（v0<v1 も、将来の
      // v1<v2 も同様に）未知フィールド欠落での上書きとみなして拒否する。
      if (incomingLearningVersion < storedLearningVersion
        || (!hasTrashPurges && latest.state && Object.hasOwn(latest.state, "trashPurges"))
        || (!hasCurrentFields && latest.state && Object.hasOwn(latest.state, "deckDeletions"))
        // 1.0.160 以降でまだ保存されていない部屋でも、1.0.133 より前の版に historyDaily を消させない。
        || (!hasTrashPurges && hasHistoryDaily(latest.state) && !hasHistoryDaily(state))) {
        // 旧クライアントは data.error をそのまま同期ステータスに表示するため、
        // 機械可読コードは code に分け、error は人間向けの日本語にする。
        return json(
          {
            error: "アプリが古いため保存できません。ページを開き直して最新版に更新してください。",
            code: "downgrade_conflict",
            syncId,
            state: latest.state,
            stateRev: latest.rev,
            updatedAt: latest.updatedAt,
          },
          409,
        );
      }
    }

    // --- D1へは常に圧縮形式で保存する（プレーン受信はここで圧縮する） ---
    // UTF-8 のバイト数は文字数以上になる。文字数で超えていれば、変換用のバッファを確保する前に断る。
    const stateJson = JSON.stringify(state);
    if (stateJson.length > MAX_INFLATED_JSON) return json({ error: "保存するデータが大きすぎます。" }, 413);
    const stateBytes = new TextEncoder().encode(stateJson);
    if (stateBytes.byteLength > MAX_INFLATED_JSON) return json({ error: "保存するデータが大きすぎます。" }, 413);
    const storedBase64 = inflated !== undefined && canStoreAsReceived(body.stateGz, inflated, stateJson, stateBytes.byteLength)
      ? body.stateGz
      : await gzipBytesToBase64(stateBytes);
    if (storedBase64.length > MAX_STORED_BASE64) return json({ error: "保存するデータが大きすぎます。" }, 413);
    const storedJson = JSON.stringify({ __gz: storedBase64 });

    const now = Date.now();
    const hasBase = body.baseRev !== undefined && body.baseRev !== null;
    const baseRev = body.baseRev;

    // 書き込みの実 rev/updatedAt は RETURNING で「その書き込み文が生成した値」を原子的に受け取る。
    // 別クエリで読み直すと、書き込みと読み直しの間に別クライアントのPUTが割り込み、
    // 他端末の rev を自分の結果として返してしまう（＝他端末更新のロストアップデート）。
    // RETURNING なら競合ウィンドウが無い。
    let savedRev = null;
    let savedUpdatedAt = now;
    let forcedOverwrite = false;
    if (current.rev === 0 && !(await rowExists(db, syncId))) {
      // 新規キー: baseRev 未指定 or 0 のときだけ作成（原子的 INSERT）
      if (!hasBase || baseRev === 0) {
        // 行を作る操作だけに上限を掛ける。既存の行への書き込みはこの分岐に入らないので、
        // 既存利用者（legacy・V2とも）の同期には影響しない。
        const usage = {};
        if (await consumeV2RateLimit(db, request, "legacy-create", usage)) return v2RateLimited();
        if (usage.full) return storageFull();
        const row = await db
          .prepare(
            "INSERT OR IGNORE INTO states (key, state, rev, updatedAt) VALUES (?, ?, 1, ?) RETURNING rev, updatedAt",
          )
          .bind(syncId, storedJson, now)
          .first();
        if (row) {
          savedRev = Number(row.rev);
          savedUpdatedAt = Number(row.updatedAt);
        }
      }
    } else if (!hasBase && incomingLearningVersion >= 1 && hasCurrentFields) {
      // baseRev 省略 = 強制上書き（「この端末を正にする」）。原子的に rev を進める。
      forcedOverwrite = true;
      const row = await db
        .prepare("UPDATE states SET state = ?, rev = rev + 1, updatedAt = ? WHERE key = ? RETURNING rev, updatedAt")
        .bind(storedJson, now, syncId)
        .first();
      if (row) {
        savedRev = Number(row.rev);
        savedUpdatedAt = Number(row.updatedAt);
      }
    } else if (hasCurrentFields || !hasBase || baseRev === current.rev) {
      // 楽観的ロック: 現在の rev が baseRev と一致するときだけ書き込む（原子的 CAS）
      // 旧クライアントは、上の確認のあとに割り込んだ保存を消さないよう、最初に読んだrevisionに固定する。
      const expectedRev = hasBase ? baseRev : current.rev;
      const row = await db
        .prepare(
          "UPDATE states SET state = ?, rev = rev + 1, updatedAt = ? WHERE key = ? AND rev = ? RETURNING rev, updatedAt",
        )
        .bind(storedJson, now, syncId, expectedRev)
        .first();
      if (row) {
        savedRev = Number(row.rev);
        savedUpdatedAt = Number(row.updatedAt);
      }
    }

    if (savedRev === null) {
      // 競合: 最新を読み直して 409 で返す（クライアントは pull→マージ→再push する）
      // state は readRow が解凍済みプレーンにして返す＝応答契約は従来と同じ。
      const latest = await readRow(db, syncId);
      if (latest.corrupt) {
        return json({ error: "保存データを読み取れません。自動競合解決を中止しました。", code: "corrupt_state" }, 500);
      }
      return json(
        { error: "conflict", syncId, state: latest.state, stateRev: latest.rev, updatedAt: latest.updatedAt },
        409,
      );
    }
    // 主書き込みがRETURNINGで成功確定した後だけ、その同一文字列を復元履歴へ残す。
    // 履歴の保存・整理はいずれもbest-effortなので、未マイグレーション環境でも200を維持する。
    await archiveRevision(db, syncId, savedRev, storedJson, "update", forcedOverwrite);
    await pruneRevisions(db, syncId);
    return json({ ok: true, syncId, stateRev: savedRev, updatedAt: savedUpdatedAt });
  }

  // methodは上で絞り込んでいるため到達しないが、将来の変更時もfail closedにする。
  return methodNotAllowed();
}

async function rowExists(db, syncId) {
  const row = await db.prepare("SELECT 1 FROM states WHERE key = ?").bind(syncId).first();
  return !!row;
}
