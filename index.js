const express = require("express");
const cors = require("cors");
const crypto = require("crypto");

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || "inkbluerainbow").trim();
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || "inktale";
const ONLINE_TTL_MS = 25000;
const MAX_PENDING_ACTIONS = 30;

const serverStartTime = Date.now();
let clearEpoch = 1;
let nextMsgId = 1;
let nextDmgIdx = 1;
let nextVisualIdx = 1;

let damageToggleActive = false;
let friendsDamageEnabled = false;
let visualSyncActive = false;
let monitorAllActive = false;

const messages = [];
const damageEvents = [];
const visualEvents = [];
const users = new Map();

// A chave é a autenticação administrativa. O nome do remetente, sozinho,
// nunca concede permissão.
function hasAdminKey(req) {
  const supplied = req.get("x-admin-api-key") || "";
  const expected = String(ADMIN_API_KEY);

  if (!supplied) return false;

  const suppliedBuffer = Buffer.from(supplied, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (suppliedBuffer.length !== expectedBuffer.length) return false;

  return crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}

function isAdminRequest(req, sender) {
  if (!hasAdminKey(req)) return false;
  if (!sender) return true;
  return String(sender).trim().toLowerCase() === ADMIN_USERNAME.toLowerCase();
}

function getOrCreateUser(username, userId) {
  const key = String(username || "").trim();
  if (!key) return null;

  let user = users.get(key);
  if (!user) {
    user = {
      username: key,
      userId: String(userId || ""),
      lastSeen: Date.now(),
      banned: false,
      pendingActions: []
    };
    users.set(key, user);
  } else {
    if (userId !== undefined && userId !== null && String(userId) !== "") {
      user.userId = String(userId);
    }
    user.lastSeen = Date.now();
  }

  return user;
}

function findUserByName(name) {
  const target = String(name || "").trim().toLowerCase();
  if (!target) return null;

  for (const user of users.values()) {
    if (user.username.toLowerCase() === target) return user;
  }

  return null;
}

function isUserOnline(user) {
  return Boolean(user && Date.now() - user.lastSeen <= ONLINE_TTL_MS);
}

function queueAction(user, action) {
  if (!user || !Array.isArray(user.pendingActions)) return false;

  // Evita que uma fila antiga cresça indefinidamente.
  if (user.pendingActions.length >= MAX_PENDING_ACTIONS) {
    user.pendingActions.shift();
  }

  user.pendingActions.push(action);
  return true;
}

function normalizeCFrame(value) {
  if (!Array.isArray(value) || value.length < 12) return null;

  const components = value.slice(0, 12).map(Number);
  if (!components.every(Number.isFinite)) return null;

  return components;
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

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "ink-global-chat", serverStartTime });
});

// Presence + entrega de ações privadas para o próprio cliente.
app.post("/ping", (req, res) => {
  const username = req.body?.username || req.body?.user;
  const userId = req.body?.userId ?? req.body?.uid ?? "";

  if (!username) {
    return res.status(400).json({ ok: false, error: "username obrigatório" });
  }

  const user = getOrCreateUser(username, userId);
  if (!user) {
    return res.status(400).json({ ok: false, error: "username inválido" });
  }

  if (user.banned) {
    return res.status(403).json({ ok: false, banned: true, error: "Banido" });
  }

  const pendingActions = user.pendingActions.splice(0, user.pendingActions.length);

  return res.json({
    ok: true,
    banned: false,
    clearEpoch,
    pendingActions,
    damageToggleActive,
    friendsDamageEnabled,
    visualSyncActive
  });
});

app.get("/get", (_req, res) => {
  let activeCount = 0;
  for (const user of users.values()) {
    if (isUserOnline(user)) activeCount++;
  }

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
  if (!isAdminRequest(req)) {
    return res.status(403).json({ ok: false, error: "API key inválida" });
  }

  damageToggleActive = Boolean(req.body?.active);
  friendsDamageEnabled = req.body?.friendsDamage !== undefined
    ? Boolean(req.body.friendsDamage)
    : damageToggleActive;

  return res.json({ ok: true, damageToggleActive, friendsDamageEnabled });
});

app.post("/damage-event", (req, res) => {
  const source = String(req.body?.source || "").trim();
  const requestedMode = req.body?.mode;
  const mode = requestedMode === "friend" ? "friend" : "admin";
  const damage = Math.max(0, Number(req.body?.damage) || 0);

  if (!source || damage <= 0 || !Number.isFinite(damage)) {
    return res.status(400).json({ ok: false, error: "Dados inválidos" });
  }

  if (mode === "admin") {
    if (!isAdminRequest(req, source)) {
      return res.status(403).json({ ok: false, error: "Ação administrativa não autorizada" });
    }
    if (!damageToggleActive) return res.json({ ok: true, ignored: true });
  } else {
    if (!friendsDamageEnabled) return res.json({ ok: true, ignored: true });
  }

  damageEvents.push({ idx: nextDmgIdx++, source, mode, damage, ts: Date.now() });
  if (damageEvents.length > 200) damageEvents.splice(0, damageEvents.length - 200);

  return res.json({ ok: true });
});

app.post("/visual-mode", (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ ok: false, error: "API key inválida" });
  }

  visualSyncActive = Boolean(req.body?.active);
  return res.json({ ok: true, visualSyncActive });
});

app.post("/visual-sync", (req, res) => {
  const owner = String(req.body?.user || "").trim();
  const visuals = req.body?.visuals;

  if (!isAdminRequest(req, owner)) {
    return res.status(403).json({ ok: false, error: "Ação visual não autorizada" });
  }

  if (!visualSyncActive) {
    return res.json({ ok: true, ignored: true, reason: "visual sync desativado" });
  }

  if (!owner || !visuals || typeof visuals !== "object") {
    return res.status(400).json({ ok: false, error: "visuals obrigatório" });
  }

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

  if (!sender || !message) {
    return res.status(400).json({ ok: false, error: "Mensagem vazia" });
  }

  if (isCommand || message.startsWith("/")) {
    if (!isAdminRequest(req, sender)) {
      return res.status(403).json({ ok: false, error: "Sem permissão de admin" });
    }

    const parts = message.trim().split(/\s+/);
    const command = parts[0].toLowerCase();
    const targetName = parts[1] || "";

    if (command === "/limpar" || command === "/clear") {
      messages.length = 0;
      clearEpoch++;
      pushMessage("System", 0, "Chat limpo pelo admin.", true, true);
      return res.json({ ok: true, message: "Chat limpo!" });
    }

    // TP: a posição enviada é a posição do ADMINISTRADOR.
    // A ação fica na fila do amigo selecionado; o ChatFriend dele
    // recebe { type: "tp", data: { cframe: [...] } } pelo /ping.
    if (command === "/tp") {
      if (!targetName) {
        return res.status(400).json({ ok: false, error: "Informe o jogador: /tp Nome" });
      }

      const target = findUserByName(targetName);
      if (!target || !isUserOnline(target)) {
        return res.status(404).json({ ok: false, error: "Jogador não encontrado ou offline" });
      }

      if (target.username.toLowerCase() === sender.toLowerCase()) {
        return res.status(400).json({ ok: false, error: "Você não pode enviar TP para si mesmo" });
      }

      const cframe = normalizeCFrame(extraData?.cframe);
      if (!cframe) {
        return res.status(400).json({ ok: false, error: "Posição do admin inválida (CFrame precisa ter 12 números)" });
      }

      const queued = queueAction(target, {
        type: "tp",
        data: { cframe },
        from: sender,
        createdAt: Date.now()
      });

      if (!queued) {
        return res.status(500).json({ ok: false, error: "Não foi possível enfileirar o TP" });
      }

      return res.json({
        ok: true,
        message: `TP enviado: ${target.username} vai para perto de você.`
      });
    }

    if (command === "/kill" || command === "/fling" || command === "/notools") {
      if (!targetName) {
        return res.status(400).json({ ok: false, error: `Informe o jogador: ${command} Nome` });
      }

      const target = findUserByName(targetName);
      if (!target || !isUserOnline(target)) {
        return res.status(404).json({ ok: false, error: "Jogador não encontrado ou offline" });
      }

      queueAction(target, { type: command.slice(1), from: sender, createdAt: Date.now() });
      return res.json({ ok: true, message: `${command} enviado para ${target.username}` });
    }

    return res.status(400).json({ ok: false, error: "Comando desconhecido" });
  }

  const msg = pushMessage(sender, senderId, message, false);
  return res.json({ ok: true, msg });
});

app.get("/admin/state", (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ ok: false, error: "API key inválida" });
  }

  const userList = [];
  for (const user of users.values()) {
    userList.push({
      username: user.username,
      userId: user.userId,
      online: isUserOnline(user),
      banned: user.banned
    });
  }

  return res.json({
    ok: true,
    users: userList,
    damageToggleActive,
    friendsDamageEnabled,
    visualSyncActive,
    monitorAllActive
  });
});

// Mantido sem chave para continuar compatível com o toggle do ChatFriend.
app.post("/monitor-all", (req, res) => {
  monitorAllActive = Boolean(req.body?.active);
  return res.json({ ok: true, monitorAllActive });
});

app.listen(PORT, () => {
  console.log(`INK Global Chat API rodando na porta ${PORT}`);
});
