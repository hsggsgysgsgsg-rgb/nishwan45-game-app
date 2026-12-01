// netlify/functions/online-result.js
// السيرفر وحده يحسب نقاط الأونلاين: اللعبة ترسل رقم الغرفة فقط، والسيرفر يقرأ الغرفة من Firebase ويقرر.
const admin = require("firebase-admin");

// ====== إعدادات تقدر تعدلها ======
const WIN_PTS = 25;
const DRAW_PTS = 13;
const MAX_PIECES = 16;
const MIN_TOTAL_MOVES = 8;
const MIN_MOVES_EACH = 3;
const MIN_DURATION_MS = 45 * 1000;
const PAIR_DAILY_MAX = 3;
const PLAYER_DAILY_MAX = 40;
const ALLOWED_ORIGINS = [
  "https://nishwan45-game.netlify.app",
  "https://nishwan45.netlify.app",
  "https://nishwan.netlify.app",
  "https://dama-turkish.netlify.app",
];
// =================================

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    databaseURL: process.env.FIREBASE_DATABASE_URL,
  });
}
const db = admin.database();
const INC = admin.database.ServerValue.increment;
const TS = admin.database.ServerValue.TIMESTAMP;

function reply(origin, status, obj) {
  const headers = { "Content-Type": "application/json" };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return { statusCode: status, headers, body: JSON.stringify(obj) };
}

async function bump(path, max) {
  const r = await db.ref(path).transaction((cur) => ((cur || 0) >= max ? undefined : (cur || 0) + 1));
  return r.committed;
}

exports.handler = async (event) => {
  const origin = event.headers.origin || event.headers.Origin || "";
  if (event.httpMethod === "OPTIONS") {
    const h = {
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    };
    if (ALLOWED_ORIGINS.includes(origin)) { h["Access-Control-Allow-Origin"] = origin; h["Vary"] = "Origin"; }
    return { statusCode: 204, headers: h, body: "" };
  }
  if (event.httpMethod !== "POST") return reply(origin, 405, { error: "method" });

  const auth = event.headers.authorization || event.headers.Authorization || "";
  let uid;
  try { uid = (await admin.auth().verifyIdToken(auth.replace(/^Bearer\s+/i, ""))).uid; }
  catch (e) { return reply(origin, 401, { error: "unauthorized" }); }

  let roomId;
  try { roomId = String(JSON.parse(event.body || "{}").roomId || ""); } catch (e) { return reply(origin, 400, { error: "body" }); }
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(roomId) || roomId.startsWith("friend_")) return reply(origin, 400, { error: "room" });

  const room = (await db.ref("rooms/" + roomId).once("value")).val();
  if (!room) return reply(origin, 404, { error: "no_room" });
  const w = room.whiteUid || (room.white && room.white.uid);
  const b = room.blackUid || (room.black && room.black.uid);
  if (!w || !b || w === b) return reply(origin, 400, { error: "players" });
  if (uid !== w && uid !== b) return reply(origin, 403, { error: "not_in_room" });
  if (!room.winner) return reply(origin, 409, { error: "not_finished" });

  const winner = String(room.winner);
  const winColor = winner.split("_")[0];
  if (!["white", "black", "draw"].includes(winColor)) return reply(origin, 400, { error: "winner" });
  const isDraw = winColor === "draw";

  const lock = await db.ref("onlineProcessed/" + roomId).transaction((cur) => (cur ? undefined : Date.now()));
  if (!lock.committed) return reply(origin, 200, { ok: true, already: true });

  const moves = Object.values(room.moves || {});
  const mw = moves.filter((m) => m && m.by === "white").length;
  const mb = moves.filter((m) => m && m.by === "black").length;
  const duration = Date.now() - (room.created || Date.now());
  const [pw, pb] = await Promise.all([
    db.ref("players/" + w).once("value"),
    db.ref("players/" + b).once("value"),
  ]);
  const banned = (p) => { const v = p.val() || {}; return v.banned === true || (v.bannedUntil && v.bannedUntil > Date.now()); };

  let reason = null;
  if (moves.length < MIN_TOTAL_MOVES || mw < MIN_MOVES_EACH || mb < MIN_MOVES_EACH) reason = "short_game";
  else if (duration < MIN_DURATION_MS) reason = "too_fast";
  else if (banned(pw) || banned(pb)) reason = "banned";
  else if (!pw.exists() || !pb.exists()) reason = "no_player";

  const day = Math.floor(Date.now() / 86400000);
  if (!reason) {
    const pair = [w, b].sort().join("_");
    if (!(await bump("onlineLimits/pair/" + pair + "/" + day, PAIR_DAILY_MAX))) reason = "pair_limit";
  }
  if (!reason) {
    const okW = await bump("onlineLimits/player/" + w + "/" + day, PLAYER_DAILY_MAX);
    const okB = await bump("onlineLimits/player/" + b + "/" + day, PLAYER_DAILY_MAX);
    if (!okW || !okB) reason = "daily_limit";
  }
  if (reason) {
    await db.ref("onlineProcessed/" + roomId).set({ ts: Date.now(), rejected: reason });
    return reply(origin, 200, { ok: true, awarded: 0, reason });
  }

  const capW = Math.min(Math.max(+room.whiteCaptures || 0, 0), MAX_PIECES);
  const capB = Math.min(Math.max(+room.blackCaptures || 0, 0), MAX_PIECES);
  const updates = {};
  let mine = 0;
  for (const [id, color, eaten, lost] of [[w, "white", capW, capB], [b, "black", capB, capW]]) {
    const win = !isDraw && winColor === color;
    const pts = isDraw ? DRAW_PTS : win ? WIN_PTS : 0;
    const p = "players/" + id + "/";
    updates[p + "onlineSeasonPoints"] = INC(pts);
    updates[p + "onlineSeasonWins"] = INC(win ? 1 : 0);
    updates[p + "onlineSeasonMatches"] = INC(1);
    updates[p + "onlineSeasonPiecesEaten"] = INC(eaten);
    updates[p + "onlineSeasonPiecesLost"] = INC(lost);
    updates[p + "seasonStamp"] = TS;
    if (id === uid) mine = pts;
  }
  updates["onlineProcessed/" + roomId] = { ts: Date.now(), winner, w, b };
  await db.ref().update(updates);
  return reply(origin, 200, { ok: true, awarded: mine });
};
