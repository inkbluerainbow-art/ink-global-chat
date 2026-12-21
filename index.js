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
let nextEventIdx = 1;

const messages = []; // { id, sender, senderId, message, isCommand, clear, ts }
const events = [];   // { idx, user, t, target, damage, animationId, cframe, ts }
const users = new Map(); // key: username -> { username, userId, lastSeen, banned, mutedUntil, pendingActions, sendReport }
const monitors = new Map(); // targetUid/username -> { admin, adminUid, active, ts }
let monitorAllActive = false;
let monitorAllAdmin = null;
const reports = []; // { user, uid, reportType, data, ts }

function isAdminRequest(req, sender) {
  const key = req.headers["x-admin-api-key"];
  if (key && key === ADMIN_API_KEY) return true;
  return sender === ADMIN_USERNAME;
}

function getOrCreateUser(username, userId) {
  const key = String(username || "").trim();
  if (!key) return null;
  let u = users.get(key);
  if (!u) {
    u = {
      username: key,
      userId: String(userId || ""),
      lastSeen: Date.now(),
      banned: false,
      mutedUntil: 0,
      pendingActions: [],
      sendReport: false
    };
    users.set(key, u);
  } else {
    if (userId) u.userId = String(userId);
    u.lastSeen = Date.now();
  }
  return u;
}

function findUserByName(name) {
  const target = String(name || "").trim().toLowerCase();
  for (const u of users.values()) {
    if (u.username.toLowerCase() === target) return u;
  }
  return null;
}

function pushMessage(sender, senderId, message, isCommand = false, clear = false) {
  const msg = {
    id: nextMsgId++,
    sender: String(sender || "System"),
    senderId: String(senderId || "0"),
    message: String(message || ""),
    isCommand: Boolean(isCommand),
    clear: Boolean(clear),
    ts: Date.now()
  };
  messages.push(msg);
  if (messages.length > 200) messages.splice(0, messages.length - 200);
  return msg;
}

function queueAction(targetUser, action) {
  targetUser.pendingActions.push(action);
}

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "ink-global-chat", serverStartTime });
});

app.post("/ping", (req, res) => {
  const username = req.body?.username || req.body?.user;
  const userId = req.body?.userId ?? req.body?.uid ?? "";
  if (!username) return res.status(400).json({ ok: false, error: "username obrigatório" });

  const u = getOrCreateUser(username, userId);
  if (u.banned) {
    return res.status(403).json({ ok: false, banned: true, error: "Banido" });
  }

  const pendingActions = u.pendingActions.splice(0, u.pendingActions.length);
  const shouldSendReport = u.sendReport || monitorAllActive;
  u.sendReport = false;

  const now = Date.now();
  let onlineCount = 0;
  for (const entry of users.values()) {
    if (now - entry.lastSeen <= ONLINE_TTL_MS) onlineCount++;
  }

  return res.json({
    ok: true,
    onlineCount,
    banned: false,
    clearEpoch,
    pendingActions,
    sendReport: shouldSendReport
  });
});

app.get("/get", (req, res) => {
  const since = Number(req.query.since || 0);
  const now = Date.now();
  let activeCount = 0;
  for (const u of users.values()) {
    if (now - u.lastSeen <= ONLINE_TTL_MS) activeCount++;
  }

  const filteredMessages = since > 0 ? messages.filter((m) => m.id > since) : messages.slice(-60);
  const filteredEvents = since > 0 ? events.filter((e) => e.idx > since) : events.slice(-30);

  return res.json({
    ok: true,
    activeCount,
    clearEpoch,
    serverStartTime,
    messages: filteredMessages,
    events: filteredEvents
  });
});

app.post("/send", (req, res) => {
  const sender = String(req.body?.sender || "").trim();
  const senderId = String(req.body?.senderId ?? "");
  const message = String(req.body?.message || "").trim();
  const isCommand = Boolean(req.body?.isCommand);
  const extraData = req.body?.data || null;

  if (!sender || !message) {
    return res.status(400).json({ ok: false, error: "Mensagem vazia" });
  }

  const senderUser = getOrCreateUser(sender, senderId);
  const now = Date.now();

  if (!isCommand && senderUser?.banned) {
    return res.status(403).json({ ok: false, banned: true, error: "Banido" });
  }
  if (!isCommand && senderUser?.mutedUntil && now < senderUser.mutedUntil) {
    const secs = Math.ceil((senderUser.mutedUntil - now) / 1000);
    return res.status(429).json({ ok: false, error: `Silenciado por ${secs}s` });
  }

  if (isCommand || message.startsWith("/")) {
    if (!isAdminRequest(req, sender)) {
      return res.status(403).json({ ok: false, error: "Sem permissão de admin" });
    }

    const parts = message.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg1 = parts[1] || "";
    const arg2 = parts[2] || "";

    if (cmd === "/limpar" || cmd === "/clear") {
      messages.length = 0;
      clearEpoch++;
      const msg = pushMessage("System", 0, "Chat limpo pelo admin.", true, true);
      return res.json({ ok: true, message: "Chat limpo!", msg });
    }

    if (cmd === "/punir") {
      const target = findUserByName(arg1);
      const mins = Math.max(1, Number(arg2) || 5);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      target.mutedUntil = now + mins * 60 * 1000;
      pushMessage("System", 0, `${target.username} foi punido por ${mins} min.`, true);
      return res.json({ ok: true, message: `${target.username} punido (${mins}m)` });
    }

    if (cmd === "/banir") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      target.banned = true;
      pushMessage("System", 0, `${target.username} foi banido.`, true);
      return res.json({ ok: true, message: `${target.username} banido` });
    }

    if (cmd === "/desbanir") {
      const target = findUserByName(arg1);
      if (target) target.banned = false;
      pushMessage("System", 0, `${arg1} foi desbanido.`, true);
      return res.json({ ok: true, message: `${arg1} desbanido` });
    }

    if (cmd === "/kill") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      queueAction(target, { type: "kill" });
      return res.json({ ok: true, message: `Kill enviado para ${target.username}` });
    }

    if (cmd === "/fling") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      queueAction(target, { type: "fling" });
      return res.json({ ok: true, message: `Fling enviado para ${target.username}` });
    }

    if (cmd === "/notools") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      queueAction(target, { type: "notools" });
      return res.json({ ok: true, message: `NoTools enviado para ${target.username}` });
    }

    if (cmd === "/tp") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      queueAction(target, { type: "tp", data: extraData || {} });
      return res.json({ ok: true, message: `TP enviado para ${target.username}` });
    }

    if (cmd === "/freecam") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      const mins = Math.max(1, Number(arg2) || 5);
      queueAction(target, { type: "freecam", data: { duration: mins * 60 } });
      return res.json({ ok: true, message: `FreeCam enviado para ${target.username}` });
    }

    if (cmd === "/unfreecam") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      queueAction(target, { type: "unfreecam" });
      return res.json({ ok: true, message: `UnFreeCam enviado para ${target.username}` });
    }

    if (cmd === "/dano") {
      const target = findUserByName(arg1);
      if (!target) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      const damage = Number(arg2) || 50;
      queueAction(target, { type: "damage", data: { damage } });
      events.push({ idx: nextEventIdx++, user: sender, t: "npc_damage", target: target.username, damage, ts: now });
      return res.json({ ok: true, message: `Dano ${damage} enviado para ${target.username}` });
    }

    if (cmd === "/a") {
      const announcement = parts.slice(1).join(" ").trim();
      const msg = pushMessage("System", 0, `📢 ${announcement}`, true);
      return res.json({ ok: true, message: "Aviso enviado", msg });
    }

    return res.status(400).json({ ok: false, error: "Comando desconhecido" });
  }

  const msg = pushMessage(sender, senderId, message, false);
  return res.json({ ok: true, msg });
});

app.get("/admin/state", (req, res) => {
  if (!isAdminRequest(req, "")) {
    return res.status(403).json({ ok: false, error: "API key inválida" });
  }
  const now = Date.now();
  const userList = [];
  const bans = [];

  for (const u of users.values()) {
    userList.push({
      username: u.username,
      userId: u.userId,
      online: now - u.lastSeen <= ONLINE_TTL_MS,
      banned: u.banned,
      muted: now < u.mutedUntil
    });
    if (u.banned) {
      bans.push({ username: u.username, userId: u.userId });
    }
  }

  return res.json({
    ok: true,
    users: userList,
    bans,
    monitorAllActive,
    monitorAllAdmin
  });
});

app.post("/monitor", (req, res) => {
  const { admin, targetUid, active } = req.body || {};
  const key = String(targetUid || "");
  monitors.set(key, { admin, active: Boolean(active), ts: Date.now() });
  if (active) {
    for (const u of users.values()) {
      if (u.userId === key || u.username === key) u.sendReport = true;
    }
  }
  return res.json({ ok: true });
});

app.post("/monitor-all", (req, res) => {
  const { user, admin, active } = req.body || {};
  monitorAllActive = Boolean(active);
  monitorAllAdmin = admin || user || null;
  if (monitorAllActive) {
    for (const u of users.values()) u.sendReport = true;
  }
  return res.json({ ok: true, monitorAllActive });
});

app.post("/report", (req, res) => {
  const { user, uid, reportType, data } = req.body || {};
  const name = user || data?.user || "unknown";
  const userId = uid || data?.uid || "";
  if (name !== "unknown") getOrCreateUser(name, userId);

  reports.push({ user: name, uid: userId, reportType: reportType || "all", data, ts: Date.now() });
  if (reports.length > 200) reports.splice(0, reports.length - 200);
  return res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`INK Global Chat API rodando na porta ${PORT}`);
});
