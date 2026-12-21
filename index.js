// ============================================================
// INK Global Chat — AdminChat (Servidor Node.js) v10.33.2
// Deploy no Render como Web Service
// ============================================================

const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

// ==== CONFIG ====
const ADMIN_API_KEY = 'inktale';
const ADMIN_USERNAME = 'inkbluerainbow';

// ==== LIMITS ====
const MAX_MESSAGES = 250;
const MAX_BODY_BYTES = 64 * 1024;
const ONLINE_TTL_MS = 20000;
const FX_MAX_PER_SENDER = 80;
const NPC_MAX_PER_SENDER = 20;
const ANIM_MAX_PER_SENDER = 15;
const NPC_MAX_HP = 10000;
const NPC_MAX_DAMAGE = 500;
const DAMAGE_MAX_PER_EVENT = 500;
const DAMAGE_MAX_PER_SECOND = 2000;
const DAMAGE_COOLDOWN_MS = 200;
const FX_MIN_POST_INTERVAL_MS = 120;
const PENDING_ACTION_TTL_MS = 30000;

// ==== STATE ====
let messages = [];
let msgIdx = 0;
let events = [];
let eventIdx = 0;

// Online users: { [userId]: { name, uid, lastSeen, ts } }
const onlineUsers = {};

// All known users (for admin/state)
const knownUsers = {};

// NPC store: { [npcId]: { id, owner, hp, maxHp, alive, position, createdAt, damageLog } }
const npcStore = {};

// Damage tracking per sender
const damageTracker = {};

// FX rate limiting
const fxRateLimit = {};
const animRateLimit = {};

// Pending actions: { [targetName]: [{ action, data, ts, from }] }
const pendingActions = {};

// Banned users: { [username]: { bannedAt, reason, by } }
const bannedUsers = {};

// Punished / Muted users: { [username]: { until, reason, by, type } }
const punishedUsers = {};

// Clear epoch (increments on each /limpar)
let clearEpoch = 0;

// Server start time
const serverStartTime = Date.now();

// ==== MIDDLEWARE ====
app.use(express.json({ limit: '64kb' }));

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, x-admin-api-key');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ==== HELPERS ====
function now() {
  return Date.now();
}

function clampStr(s, maxLen) {
  if (typeof s !== 'string') return '';
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function isNumericArray(arr, minLen) {
  return Array.isArray(arr) && arr.length >= minLen && arr.every(x => typeof x === 'number' && isFinite(x));
}

function isValidCFrame(arr) {
  return isNumericArray(arr, 12);
}

function validateMotor6DJoint(name) {
  const validJoints = [
    'RootJoint', 'Neck', 'Left Shoulder', 'Right Shoulder', 'Left Hip', 'Right Hip',
    'Root', 'Waist', 'LeftShoulder', 'RightShoulder', 'LeftElbow', 'RightElbow',
    'LeftWrist', 'RightWrist', 'LeftHip', 'RightHip', 'LeftKnee', 'RightKnee',
    'LeftAnkle', 'RightAnkle'
  ];
  return validJoints.includes(name);
}

function validateBodyPart(name) {
  const validParts = [
    'Head', 'Torso', 'Left Arm', 'Right Arm', 'Left Leg', 'Right Leg',
    'HumanoidRootPart', 'UpperTorso', 'LowerTorso', 'LeftUpperArm', 'RightUpperArm',
    'LeftLowerArm', 'RightLowerArm', 'LeftHand', 'RightHand',
    'LeftUpperLeg', 'RightUpperLeg', 'LeftLowerLeg', 'RightLowerLeg',
    'LeftFoot', 'RightFoot'
  ];
  return validParts.includes(name);
}

function validateHumanoidState(state) {
  const validStates = [
    'FallingDown', 'Running', 'RunningNoPhysics', 'StrafingNoPhysics',
    'Climbing', 'Swimming', 'GettingUp', 'Jumping', 'Landed', 'Flying',
    'Seated', 'PlatformStanding', 'Dead', 'Physics'
  ];
  return validStates.includes(state);
}

function validateBoneName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_\-]{1,40}$/.test(name);
}

function addMessage(sender, text, isSystem, extraData) {
  msgIdx++;
  const msg = {
    idx: msgIdx,
    sender: clampStr(sender, 50),
    senderId: extraData && extraData.senderId ? clampStr(String(extraData.senderId), 20) : '0',
    text: clampStr(text, 500),
    ts: now(),
    isSystem: !!isSystem,
    clear: false,
    data: extraData || null
  };
  messages.push(msg);
  if (messages.length > MAX_MESSAGES) {
    messages = messages.slice(-MAX_MESSAGES);
  }
  return msg;
}

function addEvent(evt) {
  eventIdx++;
  evt.idx = eventIdx;
  evt.ts = now();
  events.push(evt);
  if (events.length > 2000) {
    events = events.slice(-1500);
  }
  return evt;
}

function addPendingAction(targetName, action, data, from) {
  if (!pendingActions[targetName]) {
    pendingActions[targetName] = [];
  }
  pendingActions[targetName].push({
    action,
    data: data || null,
    ts: now(),
    from: from || ADMIN_USERNAME
  });
}

function cleanupOnline() {
  const t = now();
  for (const uid in onlineUsers) {
    if (t - onlineUsers[uid].lastSeen > ONLINE_TTL_MS) {
      delete onlineUsers[uid];
    }
  }
}

function cleanupPendingActions() {
  const t = now();
  for (const target in pendingActions) {
    pendingActions[target] = pendingActions[target].filter(a => t - a.ts < PENDING_ACTION_TTL_MS);
    if (pendingActions[target].length === 0) {
      delete pendingActions[target];
    }
  }
}

function cleanupNPCs() {
  const t = now();
  for (const id in npcStore) {
    const npc = npcStore[id];
    if (!npc.alive && t - npc.createdAt > 60000) {
      delete npcStore[id];
    }
    if (t - npc.createdAt > 300000) {
      delete npcStore[id];
    }
  }
}

function checkFXRate(senderId) {
  const t = now();
  if (!fxRateLimit[senderId]) {
    fxRateLimit[senderId] = { lastPost: 0, count: 0, windowStart: t };
  }
  const r = fxRateLimit[senderId];
  if (t - r.windowStart > 10000) {
    r.windowStart = t;
    r.count = 0;
  }
  if (t - r.lastPost < FX_MIN_POST_INTERVAL_MS) return false;
  if (r.count >= FX_MAX_PER_SENDER) return false;
  r.lastPost = t;
  r.count++;
  return true;
}

function checkAnimRate(senderId) {
  const t = now();
  if (!animRateLimit[senderId]) {
    animRateLimit[senderId] = { lastPost: 0, count: 0, windowStart: t };
  }
  const r = animRateLimit[senderId];
  if (t - r.windowStart > 10000) {
    r.windowStart = t;
    r.count = 0;
  }
  if (t - r.lastPost < 50) return false;
  if (r.count >= ANIM_MAX_PER_SENDER) return false;
  r.lastPost = t;
  r.count++;
  return true;
}

function checkDamageRate(senderId, damage) {
  const t = now();
  if (!damageTracker[senderId]) {
    damageTracker[senderId] = { timestamps: [], lastDamage: 0 };
  }
  const d = damageTracker[senderId];
  if (t - d.lastDamage < DAMAGE_COOLDOWN_MS) return false;
  if (damage > DAMAGE_MAX_PER_EVENT || damage <= 0) return false;
  d.timestamps = d.timestamps.filter(ts => t - ts < 1000);
  if (d.timestamps.length >= 10) return false;
  d.lastDamage = t;
  d.timestamps.push(t);
  return true;
}

function isAdminKey(req) {
  return req.headers['x-admin-api-key'] === ADMIN_API_KEY;
}

function isUserBanned(username) {
  return !!bannedUsers[username];
}

function isUserPunished(username) {
  const p = punishedUsers[username];
  if (!p) return false;
  if (p.until && now() > p.until) {
    delete punishedUsers[username];
    return false;
  }
  return true;
}

function fxCanView(senderUser, senderRole, viewerUser, viewerRole) {
  if (senderRole === 'admin' && viewerRole === 'member') return true;
  if (senderRole === 'member' && viewerRole === 'admin') return true;
  if (senderRole === 'admin' && viewerRole === 'admin') return true;
  return false;
}

function npcCanView(senderUser, viewerUser) {
  return senderUser !== viewerUser;
}

function registerUser(username, userId) {
  if (!username) return;
  if (!knownUsers[username]) {
    knownUsers[username] = {
      username,
      userId: userId || 0,
      firstSeen: now(),
      messageCount: 0
    };
  }
}

function getOnlineCount() {
  return Object.keys(onlineUsers).length;
}

function buildUsersList() {
  cleanupOnline();
  const onlineNames = new Set();
  for (const uid in onlineUsers) {
    onlineNames.add(onlineUsers[uid].name);
  }

  const users = [];
  const allNames = new Set([...Object.keys(knownUsers), ...onlineNames]);

  for (const name of allNames) {
    users.push({
      username: name,
      online: onlineNames.has(name),
      banned: !!bannedUsers[name],
      muted: !!punishedUsers[name]
    });
  }

  return users;
}

function buildBansList() {
  return Object.keys(bannedUsers).map(name => ({
    username: name,
    bannedAt: bannedUsers[name].bannedAt,
    reason: bannedUsers[name].reason || '',
    by: bannedUsers[name].by || ''
  }));
}

function buildMutesList() {
  const t = now();
  return Object.keys(punishedUsers)
    .filter(name => !punishedUsers[name].until || punishedUsers[name].until > t)
    .map(name => ({
      username: name,
      minutesLeft: punishedUsers[name].until ? Math.ceil((punishedUsers[name].until - t) / 60000) : 0,
      type: punishedUsers[name].type || 'punish',
      by: punishedUsers[name].by || ''
    }));
}

// ==== ROUTES ====

// Health check
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    version: '10.33.2',
    service: 'INK Global Chat',
    uptime: process.uptime(),
    messages: messages.length,
    events: events.length,
    online: getOnlineCount(),
    npcs: Object.keys(npcStore).length
  });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', version: '10.33.2' });
});

// ══════════════════════════════════════════════════════════════
// GET /get — messages + events + online (CORRIGIDO)
// ══════════════════════════════════════════════════════════════
app.get('/get', (req, res) => {
  cleanupOnline();
  cleanupPendingActions();
  cleanupNPCs();

  const since = parseInt(req.query.since) || -1;
  const user = clampStr(req.query.user || '', 50);
  const uid = clampStr(req.query.uid || '', 20);

  // Update online status
  if (user && uid) {
    onlineUsers[uid] = { name: user, uid, lastSeen: now(), ts: now() };
    registerUser(user, uid);
  }

  const viewerRole = (user === ADMIN_USERNAME) ? 'admin' : 'member';

  // Filter messages since index
  const newMessages = since >= 0
    ? messages.filter(m => m.idx > since)
    : messages.slice(-50);

  // Filter events since index with visibility rules
  const newEvents = events
    .filter(e => e.idx > since)
    .filter(e => {
      if (e.user === user && e.t !== 'damage' && e.t !== 'action') return false;

      const senderRole = (e.user === ADMIN_USERNAME) ? 'admin' : 'member';

      if (e.t === 'fx' || e.t === 'effect') {
        return fxCanView(e.user, senderRole, user, viewerRole);
      }
      if (e.t && e.t.startsWith('npc_')) {
        return npcCanView(e.user, user);
      }
      if (e.t === 'damage') {
        return e.target === user;
      }
      if (e.t && e.t.startsWith('anim_')) {
        return e.user !== user;
      }
      if (e.t === 'action') {
        return e.target === user;
      }
      return true;
    })
    .slice(-200);

  // Build online list
  const onlineList = {};
  for (const uidKey in onlineUsers) {
    const info = onlineUsers[uidKey];
    onlineList[uidKey] = {
      name: info.name,
      uid: info.uid
    };
  }

  res.json({
    messages: newMessages,
    events: newEvents,
    idx: eventIdx,
    msgIdx: msgIdx,
    online: onlineList,
    onlineCount: getOnlineCount(),
    clearEpoch: clearEpoch,
    serverStartTime: serverStartTime
  });
});

// ══════════════════════════════════════════════════════════════
// GET /admin/state — full state (CORRIGIDO: users/bans/mutes arrays)
// ══════════════════════════════════════════════════════════════
app.get('/admin/state', (req, res) => {
  if (!isAdminKey(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  cleanupOnline();
  cleanupPendingActions();
  cleanupNPCs();

  res.json({
    users: buildUsersList(),
    bans: buildBansList(),
    mutes: buildMutesList(),
    messages: messages,
    events: events.slice(-500),
    online: onlineUsers,
    npcs: npcStore,
    pendingActions: pendingActions,
    clearEpoch: clearEpoch,
    serverStartTime: serverStartTime,
    stats: {
      totalMessages: msgIdx,
      totalEvents: eventIdx,
      onlineCount: getOnlineCount(),
      npcCount: Object.keys(npcStore).length,
      bannedCount: Object.keys(bannedUsers).length,
      punishedCount: Object.keys(punishedUsers).length,
      knownUsers: Object.keys(knownUsers).length,
      uptime: process.uptime()
    }
  });
});

// ══════════════════════════════════════════════════════════════
// POST /send — messages + commands (CORRIGIDO)
// ══════════════════════════════════════════════════════════════
app.post('/send', (req, res) => {
  const body = req.body || {};
  const message = clampStr(body.message || '', 500);
  const sender = clampStr(body.sender || '', 50);
  const senderId = clampStr(String(body.senderId || ''), 20);
  const isCommand = body.isCommand === true;

  if (!message.trim() && !body.t) {
    return res.status(400).json({ error: 'Missing message' });
  }
  if (!sender) {
    return res.status(400).json({ error: 'Missing sender' });
  }

  // Register user
  registerUser(sender, senderId);

  // Update online
  if (senderId) {
    onlineUsers[senderId] = { name: sender, uid: senderId, lastSeen: now(), ts: now() };
  }

  // Check ban
  if (isUserBanned(sender)) {
    return res.status(403).json({ error: 'Banido do chat.', banned: true });
  }

  // Check if this is an event submission (FX/NPC/Damage/Anim)
  if (body.t && body.t !== 'msg' && body.t !== 'message') {
    return handleEventSubmission(sender, senderId, body, res);
  }

  // Check for commands
  if (isCommand || message.startsWith('/')) {
    return handleChatCommand(sender, message, body, res);
  }

  // Regular message
  const msg = addMessage(sender, message, false, { senderId });
  addEvent({ t: 'msg', user: sender, msg: message, senderId });

  res.json({ ok: true, msg });
});

// ══════════════════════════════════════════════════════════════
// POST /fx/events — FX/NPC/Damage/Anim event submission
// ══════════════════════════════════════════════════════════════
app.post('/fx/events', (req, res) => {
  const body = req.body || {};
  const evtType = clampStr(body.t || body.type || '', 30);
  const user = clampStr(body.user || '', 50);
  const uid = clampStr(String(body.uid || ''), 20);

  if (!evtType || !user) {
    return res.status(400).json({ error: 'Missing type or user' });
  }

  if (isUserBanned(user)) {
    return res.status(403).json({ error: 'Banned' });
  }

  if (isUserPunished(user) && evtType !== 'msg' && evtType !== 'damage') {
    return res.status(403).json({ error: 'Punished' });
  }

  if (uid) {
    onlineUsers[uid] = { name: user, uid, lastSeen: now(), ts: now() };
    registerUser(user, uid);
  }

  return handleEventSubmission(user, uid, body, res);
});

// ══════════════════════════════════════════════════════════════
// POST /ping — returns pendingActions (CORRIGIDO)
// ══════════════════════════════════════════════════════════════
app.post('/ping', (req, res) => {
  const body = req.body || {};
  const user = clampStr(body.user || body.username || '', 50);
  const uid = clampStr(String(body.uid || body.userId || ''), 20);

  cleanupOnline();
  cleanupPendingActions();

  if (user && uid) {
    onlineUsers[uid] = { name: user, uid, lastSeen: now(), ts: now() };
    registerUser(user, uid);
  }

  // Get pending actions for this user
  const actions = pendingActions[user] || [];
  if (actions.length > 0) {
    delete pendingActions[user];
  }

  res.json({
    ok: true,
    ts: now(),
    pendingActions: actions,
    banned: isUserBanned(user),
    onlineCount: getOnlineCount(),
    clearEpoch: clearEpoch
  });
});

// ══════════════════════════════════════════════════════════════
// GET /fx/poll — legacy compatibility
// ══════════════════════════════════════════════════════════════
app.get('/fx/poll', (req, res) => {
  cleanupOnline();
  const since = parseInt(req.query.since) || -1;
  const user = clampStr(req.query.user || '', 50);
  const uid = clampStr(String(req.query.uid || ''), 20);

  if (user && uid) {
    onlineUsers[uid] = { name: user, uid, lastSeen: now(), ts: now() };
  }

  const viewerRole = (user === ADMIN_USERNAME) ? 'admin' : 'member';
  const newEvents = events
    .filter(e => e.idx > since)
    .filter(e => {
      if (e.user === user) return false;
      const senderRole = (e.user === ADMIN_USERNAME) ? 'admin' : 'member';
      if (e.t === 'fx' || e.t === 'effect') {
        return fxCanView(e.user, senderRole, user, viewerRole);
      }
      return true;
    })
    .slice(-100);

  res.json({ events: newEvents, idx: eventIdx });
});

// ══════════════════════════════════════════════════════════════
// EVENT SUBMISSION HANDLER (FX / NPC / Damage / Anim)
// ══════════════════════════════════════════════════════════════
function handleEventSubmission(user, uid, body, res) {
  const evtType = clampStr(body.t || body.type || '', 30);

  // ═══ FX EVENTS ═══
  if (evtType === 'fx' || evtType === 'effect') {
    if (!checkFXRate(uid || user)) {
      return res.status(429).json({ error: 'Rate limited' });
    }
    const target = clampStr(body.target || 'self', 100);
    const effect = clampStr(body.effect || '', 50);
    if (target !== 'self' && !target.startsWith('char:')) {
      return res.status(400).json({ error: 'Invalid target' });
    }
    addEvent({ t: 'fx', user, uid, target, effect, visual: true });
    return res.json({ ok: true });
  }

  // ═══ NPC EVENTS ═══
  if (evtType.startsWith('npc_')) {
    return handleNPCEvent(evtType, user, uid, body, res);
  }

  // ═══ DAMAGE EVENTS ═══
  if (evtType === 'damage') {
    return handleDamageEvent(user, uid, body, res);
  }

  // ═══ ANIMATION EVENTS ═══
  if (evtType.startsWith('anim_')) {
    return handleAnimEvent(evtType, user, uid, body, res);
  }

  return res.status(400).json({ error: 'Unknown event type: ' + evtType });
}

// ══════════════════════════════════════════════════════════════
// CHAT COMMAND HANDLER
// ══════════════════════════════════════════════════════════════
function handleChatCommand(user, text, reqBody, res) {
  const isAdmin = user === ADMIN_USERNAME;
  const parts = text.split(' ');
  const cmd = parts[0].toLowerCase();
  const target = parts[1] || '';
  const arg = parts[2] || '';

  // Only admin can use admin commands
  const adminCmds = [
    '/ban', '/unban', '/punicao', '/punir', '/punish',
    '/despunir', '/unpunish', '/kill', '/fling', '/notools',
    '/tp', '/freecam', '/unfreecam', '/limpar', '/clear', '/npcdamage'
  ];

  if (!isAdmin && adminCmds.includes(cmd)) {
    return res.status(403).json({ error: 'Só Admin usa comandos.' });
  }

  switch (cmd) {

    // ═══ BAN ═══
    case '/ban': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      if (target === ADMIN_USERNAME) return res.status(400).json({ error: 'Não pode banir admin.' });

      bannedUsers[target] = {
        bannedAt: now(),
        reason: arg || 'Sem motivo',
        by: user
      };

      const msg = addMessage('System', target + ' foi banido por ' + user, true);
      addEvent({ t: 'system', msg: target + ' foi banido.' });
      return res.json({ ok: true, msg, message: target + ' banido.' });
    }

    // ═══ UNBAN ═══
    case '/unban': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      delete bannedUsers[target];
      const msg = addMessage('System', target + ' foi desbanido por ' + user, true);
      addEvent({ t: 'system', msg: target + ' foi desbanido.' });
      return res.json({ ok: true, msg, message: target + ' desbanido.' });
    }

    // ═══ PUNISH (aliases: /punicao, /punir, /punish) ═══
    case '/punicao':
    case '/punir':
    case '/punish': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      if (target === ADMIN_USERNAME) return res.status(400).json({ error: 'Não pode punir admin.' });

      const minutes = parseInt(arg) || 5;
      punishedUsers[target] = {
        until: now() + (minutes * 60 * 1000),
        reason: 'Punição',
        by: user,
        type: 'punish'
      };

      const msg = addMessage('System', target + ' punido por ' + minutes + ' minutos', true);
      addEvent({ t: 'system', msg: target + ' punido por ' + minutes + ' min.' });
      return res.json({ ok: true, msg, message: target + ' punido por ' + minutes + ' min.' });
    }

    // ═══ UNPUNISH (aliases: /despunir, /unpunish) ═══
    case '/despunir':
    case '/unpunish': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      delete punishedUsers[target];
      const msg = addMessage('System', 'Punição removida de ' + target, true);
      addEvent({ t: 'system', msg: 'Punição removida de ' + target + '.' });
      return res.json({ ok: true, msg, message: 'Punição removida de ' + target + '.' });
    }

    // ═══ KILL ═══
    case '/kill': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      addPendingAction(target, 'kill', null, user);
      const msg = addMessage('System', 'Kill em ' + target + ' por ' + user, true);
      addEvent({ t: 'system', msg: 'Kill em ' + target + '.' });
      return res.json({ ok: true, msg, message: 'Kill enviado para ' + target + '.' });
    }

    // ═══ FLING ═══
    case '/fling': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      addPendingAction(target, 'fling', null, user);
      const msg = addMessage('System', 'Fling em ' + target + ' por ' + user, true);
      addEvent({ t: 'system', msg: 'Fling em ' + target + '.' });
      return res.json({ ok: true, msg, message: 'Fling enviado para ' + target + '.' });
    }

    // ═══ NOTOOLS ═══
    case '/notools': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      addPendingAction(target, 'notools', null, user);
      const msg = addMessage('System', 'NoTools em ' + target + ' por ' + user, true);
      addEvent({ t: 'system', msg: 'NoTools em ' + target + '.' });
      return res.json({ ok: true, msg, message: 'NoTools enviado para ' + target + '.' });
    }

    // ═══ TP ═══
    case '/tp': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });

      // CFrame comes in reqBody.data
      const cfData = reqBody && reqBody.data && reqBody.data.cframe;
      if (cfData && isValidCFrame(cfData)) {
        addPendingAction(target, 'tp', { cframe: cfData }, user);
      } else {
        addPendingAction(target, 'tp', null, user);
      }

      const msg = addMessage('System', 'TP ' + target + ' até ' + user, true);
      addEvent({ t: 'system', msg: 'TP ' + target + ' até ' + user + '.' });
      return res.json({ ok: true, msg, message: 'TP enviado para ' + target + '.' });
    }

    // ═══ FREECAM ═══
    case '/freecam': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      const minutes = parseInt(arg) || 1;
      const durationSec = minutes * 60;
      addPendingAction(target, 'freecam', { duration: durationSec }, user);

      punishedUsers[target] = {
        until: now() + (durationSec * 1000),
        reason: 'FreeCam punishment',
        by: user,
        type: 'freecam'
      };

      const msg = addMessage('System', 'FreeCam ' + target + ' por ' + minutes + ' min', true);
      addEvent({ t: 'system', msg: 'FreeCam ' + target + ' por ' + minutes + ' min.' });
      return res.json({ ok: true, msg, message: 'FreeCam enviado para ' + target + '.' });
    }

    // ═══ UNFREECAM ═══
    case '/unfreecam': {
      if (!target) return res.status(400).json({ error: 'Falta nome.' });
      addPendingAction(target, 'unfreecam', null, user);
      delete punishedUsers[target];
      const msg = addMessage('System', 'FreeCam removido de ' + target, true);
      addEvent({ t: 'system', msg: 'FreeCam removido de ' + target + '.' });
      return res.json({ ok: true, msg, message: 'FreeCam removido de ' + target + '.' });
    }

    // ═══ LIMPAR / CLEAR ═══
    case '/limpar':
    case '/clear': {
      clearEpoch++;
      messages = [];
      msgIdx = 0;
      events = [];
      eventIdx = 0;
      const msg = addMessage('System', 'Chat limpo por ' + user, true);
      msg.clear = true;
      addEvent({ t: 'system', msg: 'Chat limpo.' });
      return res.json({ ok: true, msg, message: 'Chat limpo.' });
    }

    // ═══ NPC DAMAGE (from NPC touch detection) ═══
    case '/npcdamage': {
      // /npcdamage targetName damage npcId
      const damageTarget = target;
      const damage = parseInt(arg) || 10;
      const npcId = parts[3] || '';

      if (!damageTarget) return res.status(400).json({ error: 'Falta nome.' });

      // Validate NPC
      if (npcId && npcStore[npcId] && !npcStore[npcId].alive) {
        return res.status(404).json({ error: 'NPC morto.' });
      }

      if (damage <= 0 || damage > NPC_MAX_DAMAGE) {
        return res.status(400).json({ error: 'Dano inválido.' });
      }

      // Rate limit
      if (!checkDamageRate(user + '_npc', damage)) {
        return res.status(429).json({ error: 'Rate limited.' });
      }

      addEvent({
        t: 'damage',
        user,
        target: damageTarget,
        damage,
        npcId: npcId || null
      });

      return res.json({ ok: true, message: 'Dano ' + damage + ' em ' + damageTarget + '.' });
    }

    default: {
      // Unknown command — treat as regular message
      const msg = addMessage(user, text, false, { senderId: reqBody.senderId });
      addEvent({ t: 'msg', user, msg: text });
      return res.json({ ok: true, msg });
    }
  }
}

// ══════════════════════════════════════════════════════════════
// NPC EVENT HANDLER
// ══════════════════════════════════════════════════════════════
function handleNPCEvent(evtType, user, uid, body, res) {
  const npcId = clampStr(body.npcId || body.id || '', 50);

  switch (evtType) {
    case 'npc_create': {
      if (!npcId) return res.status(400).json({ error: 'Missing npcId' });

      const senderNPCs = Object.values(npcStore).filter(n => n.owner === user && n.alive);
      if (senderNPCs.length >= NPC_MAX_PER_SENDER) {
        return res.status(429).json({ error: 'NPC limit reached' });
      }

      const hp = Math.min(Math.max(parseInt(body.hp) || 100, 1), NPC_MAX_HP);
      const maxHp = Math.min(Math.max(parseInt(body.maxHp) || hp, 1), NPC_MAX_HP);
      const position = isNumericArray(body.position, 3) ? body.position : [0, 0, 0];

      npcStore[npcId] = {
        id: npcId,
        owner: user,
        hp,
        maxHp,
        alive: true,
        position,
        createdAt: now(),
        damageLog: []
      };

      addEvent({ t: 'npc_create', user, uid, npcId, hp, maxHp, position });
      return res.json({ ok: true, npcId });
    }

    case 'npc_damage': {
      if (!npcId) return res.status(400).json({ error: 'Missing npcId' });
      const npc = npcStore[npcId];
      if (!npc || !npc.alive) {
        return res.status(404).json({ error: 'NPC not found or dead' });
      }

      const damage = parseInt(body.damage) || 0;
      if (damage <= 0 || damage > NPC_MAX_DAMAGE) {
        return res.status(400).json({ error: 'Invalid damage' });
      }

      const t = now();
      npc.damageLog = npc.damageLog.filter(d => t - d.ts < 1000);
      const totalLastSec = npc.damageLog.reduce((s, d) => s + d.amount, 0);
      if (totalLastSec + damage > DAMAGE_MAX_PER_SECOND) {
        return res.status(429).json({ error: 'Damage rate limited' });
      }

      npc.damageLog.push({ ts: t, amount: damage, by: user });
      npc.hp = Math.max(0, npc.hp - damage);

      if (npc.hp <= 0) {
        npc.alive = false;
      }

      addEvent({
        t: 'npc_damage',
        user,
        uid,
        npcId,
        damage,
        newHp: npc.hp,
        alive: npc.alive
      });

      return res.json({ ok: true, npcHp: npc.hp, alive: npc.alive });
    }

    case 'npc_move': {
      if (!npcId) return res.status(400).json({ error: 'Missing npcId' });
      const npc = npcStore[npcId];
      if (!npc || !npc.alive) {
        return res.status(404).json({ error: 'NPC not found or dead' });
      }

      const position = isNumericArray(body.position, 3) ? body.position : null;
      if (!position) {
        return res.status(400).json({ error: 'Invalid position' });
      }

      if (npc.owner !== user) {
        return res.status(403).json({ error: 'Not NPC owner' });
      }

      npc.position = position;
      addEvent({ t: 'npc_move', user, uid, npcId, position });
      return res.json({ ok: true });
    }

    case 'npc_delete': {
      if (!npcId) return res.status(400).json({ error: 'Missing npcId' });
      const npc = npcStore[npcId];
      if (!npc) {
        return res.status(404).json({ error: 'NPC not found' });
      }

      if (npc.owner !== user && user !== ADMIN_USERNAME) {
        return res.status(403).json({ error: 'Not NPC owner' });
      }

      npc.alive = false;
      delete npcStore[npcId];
      addEvent({ t: 'npc_delete', user, uid, npcId });
      return res.json({ ok: true });
    }

    default:
      return res.status(400).json({ error: 'Unknown NPC event: ' + evtType });
  }
}

// ══════════════════════════════════════════════════════════════
// DAMAGE EVENT HANDLER
// ══════════════════════════════════════════════════════════════
function handleDamageEvent(user, uid, body, res) {
  const target = clampStr(body.target || '', 50);
  const damage = parseInt(body.damage) || 0;

  if (!target) {
    return res.status(400).json({ error: 'Missing target' });
  }
  if (damage <= 0 || damage > DAMAGE_MAX_PER_EVENT) {
    return res.status(400).json({ error: 'Invalid damage amount' });
  }
  if (target === user) {
    return res.status(400).json({ error: 'Cannot damage self' });
  }
  if (!checkDamageRate(uid || user, damage)) {
    return res.status(429).json({ error: 'Damage rate limited' });
  }
  if (body.npcId) {
    const npc = npcStore[body.npcId];
    if (!npc || !npc.alive) {
      return res.status(404).json({ error: 'NPC not found or dead' });
    }
  }

  addEvent({
    t: 'damage',
    user,
    uid,
    target,
    damage,
    npcId: body.npcId || null
  });

  return res.json({ ok: true });
}

// ══════════════════════════════════════════════════════════════
// ANIMATION EVENT HANDLER
// ══════════════════════════════════════════════════════════════
function handleAnimEvent(evtType, user, uid, body, res) {
  if (!checkAnimRate(uid || user)) {
    return res.status(429).json({ error: 'Animation rate limited' });
  }

  switch (evtType) {
    case 'anim_play': {
      const animId = clampStr(body.animId || body.id || '', 30);
      if (!animId || !/^\d+$/.test(animId)) {
        return res.status(400).json({ error: 'Invalid animation ID' });
      }
      addEvent({
        t: 'anim_play',
        user,
        uid,
        animId,
        looped: !!body.looped,
        speed: Math.min(Math.max(parseFloat(body.speed) || 1, 0.1), 10)
      });
      return res.json({ ok: true });
    }

    case 'anim_cframe': {
      const keyframes = body.keyframes;
      if (!Array.isArray(keyframes) || keyframes.length === 0) {
        return res.status(400).json({ error: 'Missing keyframes' });
      }
      if (keyframes.length > 60) {
        return res.status(400).json({ error: 'Too many keyframes (max 60)' });
      }

      let partCount = 0;
      for (const kf of keyframes) {
        if (!kf.parts || typeof kf.parts !== 'object') {
          return res.status(400).json({ error: 'Invalid keyframe parts' });
        }
        for (const partName in kf.parts) {
          if (!validateBodyPart(partName)) {
            return res.status(400).json({ error: 'Invalid body part: ' + partName });
          }
          if (!isValidCFrame(kf.parts[partName])) {
            return res.status(400).json({ error: 'Invalid CFrame for part: ' + partName });
          }
          partCount++;
        }
        if (kf.duration !== undefined && (typeof kf.duration !== 'number' || kf.duration < 0 || kf.duration > 5)) {
          return res.status(400).json({ error: 'Invalid keyframe duration' });
        }
      }
      if (partCount > 1800) {
        return res.status(400).json({ error: 'Too many part-keyframe entries' });
      }

      addEvent({ t: 'anim_cframe', user, uid, keyframes });
      return res.json({ ok: true });
    }

    case 'anim_motor6d': {
      const joint = clampStr(body.joint || '', 50);
      const transform = body.transform;
      if (!validateMotor6DJoint(joint)) {
        return res.status(400).json({ error: 'Invalid Motor6D joint: ' + joint });
      }
      if (!isValidCFrame(transform)) {
        return res.status(400).json({ error: 'Invalid transform CFrame' });
      }
      addEvent({ t: 'anim_motor6d', user, uid, joint, transform });
      return res.json({ ok: true });
    }

    case 'anim_bone': {
      const boneName = body.boneName;
      const transform = body.transform;
      if (!validateBoneName(boneName)) {
        return res.status(400).json({ error: 'Invalid bone name' });
      }
      if (!isValidCFrame(transform)) {
        return res.status(400).json({ error: 'Invalid transform CFrame' });
      }
      addEvent({ t: 'anim_bone', user, uid, boneName, transform });
      return res.json({ ok: true });
    }

    case 'anim_humanoid_state': {
      const state = clampStr(body.state || '', 30);
      if (!validateHumanoidState(state)) {
        return res.status(400).json({ error: 'Invalid humanoid state: ' + state });
      }
      addEvent({ t: 'anim_humanoid_state', user, uid, state });
      return res.json({ ok: true });
    }

    case 'anim_position': {
      const cframe = body.cframe;
      const velocity = body.velocity;
      if (!isValidCFrame(cframe)) {
        return res.status(400).json({ error: 'Invalid CFrame' });
      }
      if (velocity && !isNumericArray(velocity, 3)) {
        return res.status(400).json({ error: 'Invalid velocity' });
      }
      addEvent({ t: 'anim_position', user, uid, cframe, velocity: velocity || [0, 0, 0] });
      return res.json({ ok: true });
    }

    case 'anim_stop': {
      addEvent({ t: 'anim_stop', user, uid });
      return res.json({ ok: true });
    }

    case 'anim_update': {
      addEvent({ t: 'anim_update', user, uid, data: body.data || null });
      return res.json({ ok: true });
    }

    case 'anim_clear': {
      addEvent({ t: 'anim_clear', user, uid });
      return res.json({ ok: true });
    }

    default:
      return res.status(400).json({ error: 'Unknown anim event: ' + evtType });
  }
}

// ══════════════════════════════════════════════════════════════
// CLEANUP INTERVAL
// ══════════════════════════════════════════════════════════════
setInterval(() => {
  cleanupOnline();
  cleanupPendingActions();
  cleanupNPCs();

  const t = now();
  for (const key in fxRateLimit) {
    if (t - fxRateLimit[key].windowStart > 60000) delete fxRateLimit[key];
  }
  for (const key in animRateLimit) {
    if (t - animRateLimit[key].windowStart > 60000) delete animRateLimit[key];
  }
  for (const key in damageTracker) {
    if (damageTracker[key].timestamps.length === 0 && t - damageTracker[key].lastDamage > 60000) {
      delete damageTracker[key];
    }
  }
}, 30000);

// ══════════════════════════════════════════════════════════════
// START SERVER
// ══════════════════════════════════════════════════════════════
app.listen(PORT, () => {
  console.log(`[INK Global Chat] AdminChat server running on port ${PORT}`);
  console.log(`[INK Global Chat] Version: 10.33.2`);
  console.log(`[INK Global Chat] Admin: ${ADMIN_USERNAME}`);
  console.log(`[INK Global Chat] API Key: ${ADMIN_API_KEY}`);
});
