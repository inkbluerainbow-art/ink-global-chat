const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "inkbluerainbow";
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || "inktale";
const ONLINE_TTL_MS = 25000;

const serverStartTime = Date.now();
let clearEpoch = 1;
let nextMsgId = 1;
let nextDmgIdx = 1;
let nextVisualIdx = 1;

let damageToggleActive = false;
let friendsDamageEnabled = false;
let visualSyncActive = false;

const messages = [];
const damageEvents = [];
const visualEvents = [];
const users = new Map();
let monitorAllActive = false;

function isAdminRequest(req) {
  const key = req.headers["x-admin-api-key"];

  return (
    typeof key === "string" &&
    key.length > 0 &&
    key === ADMIN_API_KEY
  );
}

function getOrCreateUser(username, userId) {
  const key = String(username || "").trim();
  if (!key) return null;
  let u = users.get(key);
  if (!u) {
    u = { username: key, userId: String(userId || ""), lastSeen: Date.now(), banned: false, pendingActions: [] };
    users.set(key, u);
  } else {
    if (userId) u.userId = String(userId);
    u.lastSeen = Date.now();
  }
  return u;
}

function findUserByName(name) {
  const target = String(name || "").trim().toLowerCase();
  for (const u of users.values()) if (u.username.toLowerCase() === target) return u;
  return null;
}

function pushMessage(sender, senderId, message, isCommand = false, clear = false) {
  const msg = { id: nextMsgId++, sender: String(sender || "System"), senderId: String(senderId || "0"), message: String(message || ""), isCommand: Boolean(isCommand), clear: Boolean(clear), ts: Date.now() };
  messages.push(msg);
  if (messages.length > 200) messages.splice(0, messages.length - 200);
  return msg;
}

app.get("/", (_req, res) => res.json({ ok: true, service: "ink-global-chat", serverStartTime }));

app.post("/ping", (req, res) => {
  const username = req.body?.username || req.body?.user;
  const userId = req.body?.userId ?? req.body?.uid ?? "";
  if (!username) return res.status(400).json({ ok: false, error: "username obrigatório" });
  const u = getOrCreateUser(username, userId);
  if (u.banned) return res.status(403).json({ ok: false, banned: true, error: "Banido" });
  const pendingActions = u.pendingActions.splice(0, u.pendingActions.length);
  return res.json({ ok: true, banned: false, clearEpoch, pendingActions, damageToggleActive, friendsDamageEnabled, visualSyncActive });
});

app.get("/get", (_req, res) => {
  const now = Date.now();
  let activeCount = 0;
  for (const u of users.values()) if (now - u.lastSeen <= ONLINE_TTL_MS) activeCount++;
  return res.json({
    ok: true,
    activeCount,
    clearEpoch,
    serverStartTime,
    damageToggleActive,
    friendsDamageEnabled,
    visualSyncActive,
    messages: messages.slice(-60),
    damageEvents: damageEvents.slice(-40),
    visualEvents: visualEvents.slice(-30)
  });
});

app.post("/damage-mode", (req, res) => {
  if (!isAdminRequest(req, "")) return res.status(403).json({ ok: false, error: "API key inválida" });
  damageToggleActive = Boolean(req.body?.active);
  friendsDamageEnabled = req.body?.friendsDamage !== undefined ? Boolean(req.body.friendsDamage) : damageToggleActive;
  return res.json({ ok: true, damageToggleActive, friendsDamageEnabled });
});

app.post("/damage-event", (req, res) => {
  const source = String(req.body?.source || "").trim();
  const mode = req.body?.mode === "friend" ? "friend" : "admin";
  const damage = Math.max(0, Number(req.body?.damage) || 0);
  if (!source || damage <= 0) return res.status(400).json({ ok: false, error: "Dados inválidos" });
  if (mode === "admin" && !damageToggleActive) return res.json({ ok: true, ignored: true });
  if (mode === "friend" && !friendsDamageEnabled) return res.json({ ok: true, ignored: true });
  damageEvents.push({ idx: nextDmgIdx++, source, mode, damage, ts: Date.now() });
  if (damageEvents.length > 200) damageEvents.splice(0, damageEvents.length - 200);
  return res.json({ ok: true });
});

app.post("/visual-mode", (req, res) => {
  if (!isAdminRequest(req, "")) return res.status(403).json({ ok: false, error: "API key inválida" });
  visualSyncActive = Boolean(req.body?.active);
  return res.json({ ok: true, visualSyncActive });
});

app.post("/visual-sync", (req, res) => {
  const owner = String(req.body?.user || "").trim();
  const visuals = req.body?.visuals;
  if (!owner || !visuals) return res.status(400).json({ ok: false, error: "visuals obrigatório" });
  visualEvents.push({ idx: nextVisualIdx++, owner, visuals, ts: Date.now() });
  if (visualEvents.length > 150) visualEvents.splice(0, visualEvents.length - 150);
  return res.json({ ok: true });
});

app.post("/send", (req, res) => {
  const sender = String(req.body?.sender || "").trim();
  const senderId = String(req.body?.senderId ?? "");
  const message = String(req.body?.message || "").trim();
  const isCommand = Boolean(req.body?.isCommand);
  const extraData = req.body?.data || null;
  if (!sender || !message) return res.status(400).json({ ok: false, error: "Mensagem vazia" });

  if (isCommand || message.startsWith("/")) {
    if (!isAdminRequest(req, sender)) return res.status(403).json({ ok: false, error: "Sem permissão de admin" });
    const parts = message.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg1 = parts[1] || "";

    if (cmd === "/limpar" || cmd === "/clear") {
      messages.length = 0; clearEpoch++;
      pushMessage("System", 0, "Chat limpo pelo admin.", true, true);
      return res.json({ ok: true, message: "Chat limpo!" });
    }
    if (cmd === "/tp") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      if (!extraData || !Array.isArray(extraData.cframe) || extraData.cframe.length < 12) return res.status(400).json({ ok: false, error: "Posição do admin inválida" });
      target.pendingActions.push({ type: "tp", data: { cframe: extraData.cframe } });
      return res.json({ ok: true, message: `TP enviado: ${target.username} indo pro seu lado` });
    }
    if (cmd === "/kill" || cmd === "/fling" || cmd === "/notools") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      target.pendingActions.push({ type: cmd.slice(1) });
      return res.json({ ok: true, message: `${cmd} enviado para ${target.username}` });
    }
    return res.status(400).json({ ok: false, error: "Comando desconhecido" });
  }

  const msg = pushMessage(sender, senderId, message, false);
  return res.json({ ok: true, msg });
});

app.get("/admin/state", (req, res) => {
  if (!isAdminRequest(req, "")) return res.status(403).json({ ok: false, error: "API key inválida" });
  const now = Date.now();
  const userList = [];
  for (const u of users.values()) {
    userList.push({ username: u.username, userId: u.userId, online: now - u.lastSeen <= ONLINE_TTL_MS, banned: u.banned });
  }
  return res.json({ ok: true, users: userList, damageToggleActive, friendsDamageEnabled, visualSyncActive, monitorAllActive });
});

app.post("/monitor-all", (req, res) => {
  monitorAllActive = Boolean(req.body?.active);
  return res.json({ ok: true, monitorAllActive });
});

app.listen(PORT, () => console.log(`INK Global Chat API rodando na porta ${PORT}`));
