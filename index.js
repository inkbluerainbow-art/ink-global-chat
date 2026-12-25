// INK GLOBAL CHAT - Server (Render)
// Express + CORS, comandos administrativos, sincronização visual,
// monitoramento, ações para amigos e identificação da instância Roblox.
//
// IMPORTANTE SOBRE TP:
// O Node registra GameId/PlaceId/JobId e enfileira ações tpToFriend/gameTp.
// O cliente Roblox do administrador/amigo precisa consumir /ping e executar
// a ação localmente; o Node não executa TeleportService.
'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN = String(process.env.ADMIN_USERNAME || 'inkbluerainbow').trim().toLowerCase();
const KEY = String(process.env.ADMIN_API_KEY || 'inktale');

// Moderadores solicitados. O nome é comparado sem diferenciar maiúsculas/minúsculas.
const MODERATORS = new Set([
  'outerinkblue',
  'dueieid',
  'willin6628',
  'inkblueguardian'
]);

const ONLINE_TTL = 25000;
const PENDING_TTL = 30000;
const MAX_BODY = 1024 * 1024;
const MAX_MESSAGES = 250;
const MAX_PENDING = 50;
const MAX_DAMAGE_EVENTS = 200;
const MAX_VISUAL_EVENTS = 150;
const MAX_REPORTS = 200;
const REPORT_TTL = 15000;

const app = express();
app.disable('x-powered-by');
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-admin-api-key'],
  optionsSuccessStatus: 204
}));
app.use(express.json({ limit: MAX_BODY }));

const startTime = Date.now();
let clearEpoch = 1;
let msgIdx = 0;
let dmgIdx = 0;
let visualIdx = 0;
let damageToggleActive = false;
let friendsDamageEnabled = false;
let visualSyncActive = false;

const MSGS = [];
const DAMAGE_EVENTS = [];
const VISUAL_EVENTS = [];
const USERS = new Map();
const PENDING = new Map();
const MONITOR = new Map();
const VIEWERS = new Set();
const REPORTERS = new Set();
const REPORTS = [];

// ────────────────────── HELPERS ──────────────────────

function userKey(name) {
  return String(name || '').trim().toLowerCase();
}

function isStaff(name) {
  const key = userKey(name);
  return Boolean(key && (key === ADMIN || MODERATORS.has(key)));
}

function hasAdminKey(req) {
  const supplied = Buffer.from(String(req.headers['x-admin-api-key'] || ''), 'utf8');
  const expected = Buffer.from(KEY, 'utf8');
  if (!supplied.length || supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(supplied, expected);
}

function isAdminRequest(req, sender) {
  return hasAdminKey(req) && (!sender || isStaff(sender));
}

function sendJSON(res, statusCode, data) {
  if (res.writableEnded || res.headersSent) return;
  res.set('Cache-Control', 'no-store');
  return res.status(statusCode).json(data);
}

function readPostBody(req) {
  const body = req.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function cleanId(value) {
  if (value === undefined || value === null) return '';
  const s = String(value).trim();
  return s.length <= 100 ? s : '';
}

function trackUser(username, userId, session = {}) {
  const name = String(username || '').trim();
  if (!name) return null;

  const key = userKey(name);
  let user = USERS.get(key);
  if (!user) {
    user = {
      username: name,
      userId: cleanId(userId),
      gameId: '',       // Universe ID (game.GameId)
      placeId: '',      // Place ID (game.PlaceId)
      jobId: '',        // Server instance ID (game.JobId)
      cframe: null,     // posição atual do HumanoidRootPart (12 componentes)
      lastSeen: Date.now(),
      banned: false
    };
    USERS.set(key, user);
  }

  user.username = name;
  if (userId !== undefined && userId !== null && String(userId) !== '') {
    user.userId = cleanId(userId);
  }

  // Atualiza os IDs apenas quando o cliente realmente os envia.
  if (session && typeof session === 'object') {
    const gameId = cleanId(session.gameId);
    const placeId = cleanId(session.placeId);
    const jobId = cleanId(session.jobId);
    if (gameId) user.gameId = gameId;
    if (placeId) user.placeId = placeId;
    if (jobId) user.jobId = jobId;
    const cframe = normalizeCFrame(session.cframe);
    if (cframe) user.cframe = cframe;
  }

  user.lastSeen = Date.now();
  return user;
}

function findUserByName(name) {
  return USERS.get(userKey(name)) || null;
}

function isOnline(user) {
  return Boolean(user && Date.now() - user.lastSeen <= ONLINE_TTL);
}

function onlineCount() {
  let count = 0;
  for (const user of USERS.values()) if (isOnline(user)) count++;
  return count;
}

function publicSession(user) {
  if (!user) return null;
  return {
    gameId: user.gameId || '',
    placeId: user.placeId || '',
    jobId: user.jobId || ''
  };
}

function queueAction(user, type, data) {
  if (!user) return false;
  const key = userKey(user.username);
  let list = PENDING.get(key);
  if (!list) {
    list = [];
    PENDING.set(key, list);
  }
  if (list.length >= MAX_PENDING) list.shift();
  list.push({ type, data: data || null, ts: Date.now() });
  return true;
}

function getPending(user) {
  if (!user) return [];
  const key = userKey(user.username);
  const list = PENDING.get(key) || [];
  const now = Date.now();
  const valid = list.filter(action => now - action.ts < PENDING_TTL);
  PENDING.delete(key);
  return valid;
}

function normalizeCFrame(value) {
  if (!Array.isArray(value) || value.length < 12) return null;
  const cframe = value.slice(0, 12).map(Number);
  return cframe.every(Number.isFinite) ? cframe : null;
}

function addMessage(sender, senderId, message, isSystem, clear) {
  const item = {
    id: ++msgIdx,
    sender: String(sender || 'System'),
    senderId: String(senderId || '0'),
    message: String(message || '').slice(0, 500),
    isCommand: Boolean(isSystem),
    clear: Boolean(clear),
    ts: Date.now()
  };
  MSGS.push(item);
  if (MSGS.length > MAX_MESSAGES) MSGS.splice(0, MSGS.length - MAX_MESSAGES);
  return item;
}

function cleanupReports() {
  const now = Date.now();
  while (REPORTS.length && (now - REPORTS[0].ts > REPORT_TTL || REPORTS.length > MAX_REPORTS)) {
    REPORTS.shift();
  }
}

function shouldReport(uid) {
  return REPORTERS.has(String(uid || ''));
}

function addTargetAction(sender, targetName, type, data, res, displayText) {
  if (!targetName) {
    return sendJSON(res, 400, { ok: false, error: `Especifique o jogador: /${type} Nome` });
  }

  const target = findUserByName(targetName);
  if (!target || !isOnline(target)) {
    return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado ou offline.' });
  }
  if (userKey(target.username) === userKey(sender)) {
    return sendJSON(res, 400, { ok: false, error: 'Este comando não pode ser enviado para você mesmo.' });
  }

  queueAction(target, type, data);
  const message = displayText || `${type}: ${target.username}`;
  addMessage('System', '0', message, true, false);
  return sendJSON(res, 200, { ok: true, message });
}

function sameRobloxInstance(a, b) {
  if (!a || !b || !a.placeId || !b.placeId || !a.jobId || !b.jobId) return null;
  return a.placeId === b.placeId && a.jobId === b.jobId;
}

// ────────────────────── COMANDOS ──────────────────────

function handleCommand(req, res, sender, senderId, body) {
  if (!isAdminRequest(req, sender)) {
    return sendJSON(res, 403, { ok: false, error: 'Sem permissão de administrador/moderador.' });
  }

  const text = String(body.message || '').trim().slice(0, 500);
  const parts = text.split(/\s+/);
  const command = (parts[0] || '').toLowerCase();
  const targetName = parts[1] || '';
  const target = findUserByName(targetName);

  if (command === '/help') {
    return sendJSON(res, 200, {
      ok: true,
      role: userKey(sender) === ADMIN ? 'admin' : 'moderator',
      help: [
        '— MODERAÇÃO —',
        '/punir Nome | /despunir Nome',
        '/banir Nome | /desbanir Nome',
        '/limpar',
        '/a mensagem',
        '',
        '— AÇÕES —',
        '/kill Nome | /fling Nome | /notools Nome',
        '/tp Nome — segue para o amigo / convida para a sessão do admin',
        '/dano Nome [valor]',
        '/gameid [Nome] — consulta GameId, PlaceId e JobId registrados',
        '/freecam Nome [min] | /unfreecam Nome',
        '',
        '— EXTRAS PARA AMIGO —',
        '/touchfling Nome | /untouchfling Nome',
        '/skybox Nome [ID] | /unskybox Nome',
        '/decalspam Nome [ID] | /undecalspam Nome',
        '/music Nome [ID] | /playsong Nome ID | /stopmusic Nome',
        '/espplayers Nome | /unespplayers Nome',
        '/espnpc Nome | /unespnpc Nome',
        '/fly Nome [speed] | /setflyspeed Nome speed | /stopfly Nome',
        '/spawnpoint Nome | /despawn Nome',
        '/gravity Nome valor | /ungravity Nome',
        '',
        '— TP ENTRE INSTÂNCIAS —',
        'Mesma instância: o administrador recebe tpToFriend e aparece ao lado do amigo.',
        'Outra instância: o amigo recebe gameTp com o PlaceId do administrador.',
        'O cliente do amigo precisa reconhecer gameTp e iniciar o próprio teleporte.'
      ].join('\n')
    });
  }

  // ── IDs DA EXPERIÊNCIA / INSTÂNCIA ──
  // /gameid consulta os IDs do próprio remetente; /gameid Nome consulta outro usuário.
  // Os valores são preenchidos pelo cliente nos campos gameId/placeId/jobId de /ping ou /send.
  if (command === '/gameid' || command === '/copygameid') {
    const selectedUser = targetName ? findUserByName(targetName) : findUserByName(sender);
    if (!selectedUser) {
      return sendJSON(res, 404, { ok: false, error: 'Jogador ainda não registrado. Entre no jogo e aguarde o /ping.' });
    }

    const session = publicSession(selectedUser);
    if (!session.gameId && !session.placeId && !session.jobId) {
      return sendJSON(res, 409, {
        ok: false,
        error: 'O cliente ainda não enviou os IDs. Inclua gameId, placeId e jobId no corpo enviado ao /ping.',
        username: selectedUser.username
      });
    }

    const resultMessage = [
      `IDs de ${selectedUser.username}`,
      `GameId: ${session.gameId || 'não recebido'}`,
      `PlaceId: ${session.placeId || 'não recebido'}`,
      `JobId: ${session.jobId || 'não recebido'}`
    ].join(' | ');

    return sendJSON(res, 200, {
      ok: true,
      username: selectedUser.username,
      ...session,
      message: resultMessage
    });
  }

  // ── MODERAÇÃO ──
  if (['/punir', '/punicao', '/punish'].includes(command)) {
    if (!target || !isOnline(target)) {
      return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado ou offline.' });
    }
    if (userKey(target.username) === userKey(sender)) {
      return sendJSON(res, 400, { ok: false, error: 'Não é possível aplicar em você mesmo.' });
    }
    queueAction(target, 'punish');
    addMessage('System', '0', `⚠ ${target.username} recebeu uma punição`, true, false);
    return sendJSON(res, 200, { ok: true, message: `Punição enviada: ${target.username}` });
  }

  if (['/despunir', '/unpunish'].includes(command)) {
    if (!target) return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado.' });
    queueAction(target, 'unpunish');
    addMessage('System', '0', `✅ Punição removida: ${target.username}`, true, false);
    return sendJSON(res, 200, { ok: true, message: `Punição removida: ${target.username}` });
  }

  if (command === '/banir') {
    if (!target) return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado.' });
    if (isStaff(target.username)) {
      return sendJSON(res, 400, { ok: false, error: 'Não é possível banir um administrador ou moderador.' });
    }
    target.banned = true;
    PENDING.delete(userKey(target.username));
    addMessage('System', '0', `🚫 ${target.username} banido`, true, false);
    return sendJSON(res, 200, { ok: true, message: `Banido: ${target.username}` });
  }

  if (command === '/desbanir') {
    if (!target) return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado.' });
    target.banned = false;
    PENDING.delete(userKey(target.username));
    addMessage('System', '0', `✅ ${target.username} desbanido`, true, false);
    return sendJSON(res, 200, { ok: true, message: `Desbanido: ${target.username}` });
  }

  if (command === '/limpar' || command === '/clear') {
    clearEpoch++;
    MSGS.length = 0;
    const msg = addMessage(sender, senderId, '🗑 Chat limpo', true, true);
    return sendJSON(res, 200, { ok: true, msg, message: 'Chat limpo!' });
  }

  // ── AÇÕES BÁSICAS ──
  if (command === '/kill') return addTargetAction(sender, targetName, 'kill', null, res, `Kill enviado: ${targetName}`);
  if (command === '/fling') return addTargetAction(sender, targetName, 'fling', null, res, `Fling enviado: ${targetName}`);
  if (command === '/notools') return addTargetAction(sender, targetName, 'notools', null, res, `NoTools enviado: ${targetName}`);

  if (command === '/tp') {
    if (!targetName) return sendJSON(res, 400, { ok: false, error: 'Informe o jogador: /tp Nome' });
    if (!target || !isOnline(target)) {
      return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado ou offline.' });
    }
    if (userKey(target.username) === userKey(sender)) {
      return sendJSON(res, 400, { ok: false, error: 'Você não pode enviar TP para si mesmo.' });
    }

    const requester = findUserByName(sender);
    if (!requester || !requester.placeId) {
      return sendJSON(res, 409, {
        ok: false,
        error: 'O administrador ainda não enviou o PlaceId. Atualize o /ping com gameId, placeId e jobId.'
      });
    }

    const sameInstance = sameRobloxInstance(requester, target);

    // Os dois já estão exatamente na mesma instância: mover o administrador
    // para perto do amigo. A ação vai para o próprio administrador.
    if (sameInstance === true) {
      if (!Array.isArray(target.cframe) || target.cframe.length !== 12) {
        return sendJSON(res, 409, {
          ok: false,
          error: 'A posição do amigo ainda não chegou. O cliente dele precisa enviar cframe no /ping.'
        });
      }
      queueAction(requester, 'tpToFriend', {
        username: target.username,
        cframe: target.cframe,
        offset: [3, 0, 0]
      });
      addMessage('System', '0', `📍 ${sender} vai até ${target.username}`, true, false);
      return sendJSON(res, 200, {
        ok: true,
        mode: 'same-instance',
        action: 'tpToFriend',
        message: `TP: você será colocado ao lado de ${target.username}.`
      });
    }

    // Em outro servidor/experiência: enviar a sessão do administrador ao amigo.
    // O cliente do amigo precisa reconhecer 'gameTp' e iniciar o próprio teleporte.
    queueAction(target, 'gameTp', {
      gameId: requester.gameId || '',
      placeId: requester.placeId,
      jobId: requester.jobId || '',
      requestedBy: requester.username,
      sameExperience: Boolean(
        requester.gameId && target.gameId && requester.gameId === target.gameId
      )
    });

    addMessage('System', '0', `🌐 Solicitação de entrada enviada para ${target.username}`, true, false);
    return sendJSON(res, 200, {
      ok: true,
      mode: 'different-instance',
      action: 'gameTp',
      target: target.username,
      destination: {
        gameId: requester.gameId || '',
        placeId: requester.placeId,
        jobId: requester.jobId || ''
      },
      message: `Solicitação de TP enviada para ${target.username}. O cliente dele precisa receber e executar gameTp.`
    });
  }

  if (command === '/dano') {
    const amount = Math.max(1, Math.min(100000, parseInt(parts[2], 10) || 50));
    return addTargetAction(sender, targetName, 'damage', { damage: amount }, res, `Dano ${amount} enviado para ${targetName}`);
  }

  if (command === '/a') {
    const announcement = parts.slice(1).join(' ').trim();
    if (!announcement) return sendJSON(res, 400, { ok: false, error: 'Escreva o aviso: /a mensagem' });
    const msg = addMessage(sender, senderId, `📢 ${announcement}`, true, false);
    return sendJSON(res, 200, { ok: true, msg, message: 'Aviso enviado.' });
  }

  // ── FREECAM ──
  if (command === '/freecam') {
    const minutes = Math.max(1, Math.min(60, parseInt(parts[2], 10) || 5));
    return addTargetAction(sender, targetName, 'freecam', { duration: minutes * 60 }, res, `FreeCam: ${targetName} (${minutes} min)`);
  }
  if (command === '/unfreecam' || command === '/stopfreecam') {
    return addTargetAction(sender, targetName, 'unfreecam', null, res, `FreeCam desativada: ${targetName}`);
  }

  // ── TOUCHFLING ──
  if (command === '/touchfling') {
    return addTargetAction(sender, targetName, 'touchfling', null, res, `TouchFling ativado em ${targetName}`);
  }
  if (command === '/untouchfling' || command === '/stoptouchfling') {
    return addTargetAction(sender, targetName, 'untouchfling', null, res, `TouchFling desativado em ${targetName}`);
  }

  // ── SET SKYBOX ──
  if (command === '/skybox') {
    const skyboxId = parts[2] || '158118263';
    return addTargetAction(sender, targetName, 'skybox', { skyboxId: String(skyboxId) }, res, `Skybox ${skyboxId} aplicada em ${targetName}`);
  }
  if (command === '/unskybox') {
    return addTargetAction(sender, targetName, 'unskybox', null, res, `Skybox removida de ${targetName}`);
  }

  // ── DECAL SPAM ──
  if (command === '/decalspam') {
    const decalId = parts[2] || '158118263';
    return addTargetAction(sender, targetName, 'decalspam', { decalId: String(decalId) }, res, `Decal Spam ${decalId} ativado em ${targetName}`);
  }
  if (command === '/undecalspam') {
    return addTargetAction(sender, targetName, 'undecalspam', null, res, `Decal Spam desativado em ${targetName}`);
  }

  // ── MUSIC ──
  if (command === '/music') {
    const soundId = parts[2] || '';
    return addTargetAction(sender, targetName, 'music', { soundId: String(soundId) }, res,
      `Music ${soundId ? '(' + soundId + ') ' : ''}ativado em ${targetName}`);
  }
  if (command === '/playsong') {
    const soundId = parts[2] || '';
    if (!soundId) return sendJSON(res, 400, { ok: false, error: 'Informe o ID: /playsong Nome SoundID' });
    return addTargetAction(sender, targetName, 'playsong', { soundId: String(soundId) }, res,
      `▶ Música ${soundId} tocando em ${targetName}`);
  }
  if (command === '/stopmusic') {
    return addTargetAction(sender, targetName, 'stopmusic', null, res, `Music desativado em ${targetName}`);
  }

  // ── ESP PLAYERS ──
  if (command === '/espplayers') {
    return addTargetAction(sender, targetName, 'espplayers', null, res, `ESP Players ativado em ${targetName}`);
  }
  if (command === '/unespplayers') {
    return addTargetAction(sender, targetName, 'unespplayers', null, res, `ESP Players desativado em ${targetName}`);
  }

  // ── ESP NPC ──
  if (command === '/espnpc') {
    return addTargetAction(sender, targetName, 'espnpc', null, res, `ESP NPC ativado em ${targetName}`);
  }
  if (command === '/unespnpc') {
    return addTargetAction(sender, targetName, 'unespnpc', null, res, `ESP NPC desativado em ${targetName}`);
  }

  // ── FLY ──
  if (command === '/fly') {
    const speed = Math.max(1, Math.min(200, parseInt(parts[2], 10) || 50));
    return addTargetAction(sender, targetName, 'fly', { speed }, res, `Fly (speed ${speed}) ativado em ${targetName}`);
  }
  if (command === '/setflyspeed') {
    const speed = Math.max(1, Math.min(200, parseInt(parts[2], 10) || 50));
    return addTargetAction(sender, targetName, 'setflyspeed', { speed }, res, `Fly speed ${speed} em ${targetName}`);
  }
  if (command === '/stopfly') {
    return addTargetAction(sender, targetName, 'stopfly', null, res, `Fly desativado em ${targetName}`);
  }

  // ── SPAWNPOINT ──
  if (command === '/spawnpoint') {
    return addTargetAction(sender, targetName, 'spawnpoint', null, res, `Spawnpoint criado para ${targetName}`);
  }
  if (command === '/despawn' || command === '/removespawn') {
    return addTargetAction(sender, targetName, 'despawn', null, res, `Spawnpoint removido de ${targetName}`);
  }

  // ── GRAVITY ──
  if (command === '/gravity') {
    const value = parseInt(parts[2], 10);
    if (Number.isNaN(value) || value < 0 || value > 500) {
      return sendJSON(res, 400, { ok: false, error: 'Valor inválido: /gravity Nome 50 (0-500)' });
    }
    return addTargetAction(sender, targetName, 'gravity', { value }, res, `Gravity ${value} aplicada em ${targetName}`);
  }
  if (command === '/ungravity') {
    return addTargetAction(sender, targetName, 'ungravity', null, res, `Gravity restaurada em ${targetName}`);
  }

  return sendJSON(res, 400, { ok: false, error: 'Comando desconhecido. Use /help para ver os comandos.' });
}

// ────────────────────── ROTAS ──────────────────────

app.use((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;
  const method = req.method || 'GET';

  try {
    // HEALTH
    if ((path === '/' || path === '/health') && method === 'GET') {
      return sendJSON(res, 200, {
        ok: true,
        name: 'INK Global Chat',
        online: onlineCount(),
        uptime: Date.now() - startTime,
        moderators: [...MODERATORS]
      });
    }

    // GET
    if (path === '/get' && method === 'GET') {
      const queryUser = url.searchParams.get('user') || '';
      const queryUid = url.searchParams.get('uid') || '';
      const session = {
        gameId: url.searchParams.get('gameId') || '',
        placeId: url.searchParams.get('placeId') || '',
        jobId: url.searchParams.get('jobId') || ''
      };
      if (queryUser) trackUser(queryUser, queryUid, session);

      cleanupReports();
      let monitorData = null;
      if (VIEWERS.has(queryUid)) monitorData = REPORTS.slice(-30);
      const monitored = MONITOR.get(queryUid);
      if (monitored && monitored.size) {
        const filtered = REPORTS.filter(report => monitored.has(String(report.uid || '')));
        const merged = monitorData ? monitorData.slice() : [];
        for (const report of filtered) {
          if (!merged.some(item => item.ts === report.ts && item.uid === report.uid)) merged.push(report);
        }
        monitorData = merged.slice(-30);
      }

      const online = onlineCount();
      return sendJSON(res, 200, {
        ok: true,
        messages: MSGS.slice(-60),
        damageEvents: DAMAGE_EVENTS.slice(-40),
        visualEvents: VISUAL_EVENTS.slice(-30),
        monitorData: monitorData && monitorData.length ? monitorData : null,
        onlineCount: online,
        activeCount: online,
        clearEpoch,
        serverStartTime: startTime,
        damageToggleActive,
        friendsDamageEnabled,
        visualSyncActive,
        monitorAllActive: VIEWERS.size > 0
      });
    }

    // SEND
    if (path === '/send' && method === 'POST') {
      const body = readPostBody(req);
      const sender = String(body.sender || '').trim();
      const senderId = String(body.senderId ?? '');
      const message = String(body.message || '').trim().slice(0, 500);
      if (!sender || !message) {
        return sendJSON(res, 400, { ok: false, error: 'Campos sender e message são obrigatórios.' });
      }

      trackUser(sender, senderId, body);
      if (Boolean(body.isCommand) || message.startsWith('/')) {
        return handleCommand(req, res, sender, senderId, { ...body, message });
      }
      const msg = addMessage(sender, senderId, message, false, false);
      return sendJSON(res, 200, { ok: true, msg });
    }

    // PING
    if (path === '/ping' && method === 'POST') {
      const body = readPostBody(req);
      const username = body.username || body.user;
      const uid = String(body.userId ?? body.uid ?? '');
      if (!username) return sendJSON(res, 400, { ok: false, error: 'username obrigatório.' });

      const user = trackUser(username, uid, body);
      if (!user) return sendJSON(res, 400, { ok: false, error: 'username inválido.' });

      if (user.banned) {
        PENDING.delete(userKey(user.username));
        return sendJSON(res, 200, {
          ok: true,
          banned: true,
          clearEpoch,
          pendingActions: [],
          damageToggleActive,
          friendsDamageEnabled,
          visualSyncActive,
          sendReport: shouldReport(uid)
        });
      }

      return sendJSON(res, 200, {
        ok: true,
        banned: false,
        clearEpoch,
        pendingActions: getPending(user),
        damageToggleActive,
        friendsDamageEnabled,
        visualSyncActive,
        sendReport: shouldReport(uid)
      });
    }

    // DAMAGE MODE
    if (path === '/damage-mode' && method === 'POST') {
      const body = readPostBody(req);
      if (!isAdminRequest(req)) return sendJSON(res, 403, { ok: false, error: 'API key inválida.' });
      damageToggleActive = Boolean(body.active);
      friendsDamageEnabled = body.friendsDamage !== undefined ? Boolean(body.friendsDamage) : damageToggleActive;
      return sendJSON(res, 200, { ok: true, damageToggleActive, friendsDamageEnabled });
    }

    // DAMAGE EVENT
    if (path === '/damage-event' && method === 'POST') {
      const body = readPostBody(req);
      const source = String(body.source || '').trim();
      const mode = body.mode === 'friend' ? 'friend' : 'admin';
      const damage = Number(body.damage);
      if (!source || !Number.isFinite(damage) || damage <= 0) {
        return sendJSON(res, 400, { ok: false, error: 'Dados inválidos.' });
      }
      if (mode === 'admin') {
        if (!isAdminRequest(req, source)) return sendJSON(res, 403, { ok: false, error: 'Não autorizado.' });
        if (!damageToggleActive) return sendJSON(res, 200, { ok: true, ignored: true });
      } else if (!friendsDamageEnabled) {
        return sendJSON(res, 200, { ok: true, ignored: true });
      }

      DAMAGE_EVENTS.push({ idx: ++dmgIdx, source, mode, damage, ts: Date.now() });
      if (DAMAGE_EVENTS.length > MAX_DAMAGE_EVENTS) {
        DAMAGE_EVENTS.splice(0, DAMAGE_EVENTS.length - MAX_DAMAGE_EVENTS);
      }
      return sendJSON(res, 200, { ok: true });
    }

    // VISUAL MODE
    if (path === '/visual-mode' && method === 'POST') {
      const body = readPostBody(req);
      if (!isAdminRequest(req)) return sendJSON(res, 403, { ok: false, error: 'API key inválida.' });
      visualSyncActive = Boolean(body.active);
      return sendJSON(res, 200, { ok: true, visualSyncActive });
    }

    // VISUAL SYNC
    if (path === '/visual-sync' && method === 'POST') {
      const body = readPostBody(req);
      const owner = String(body.user || '').trim();
      const visuals = body.visuals;
      if (!isAdminRequest(req, owner)) return sendJSON(res, 403, { ok: false, error: 'Não autorizado.' });
      if (!visualSyncActive) return sendJSON(res, 200, { ok: true, ignored: true });
      if (!owner || !visuals || typeof visuals !== 'object') {
        return sendJSON(res, 400, { ok: false, error: 'visuals obrigatório.' });
      }
      VISUAL_EVENTS.push({ idx: ++visualIdx, owner, visuals, ts: Date.now() });
      if (VISUAL_EVENTS.length > MAX_VISUAL_EVENTS) {
        VISUAL_EVENTS.splice(0, VISUAL_EVENTS.length - MAX_VISUAL_EVENTS);
      }
      return sendJSON(res, 200, { ok: true });
    }

    // MONITOR
    if (path === '/monitor' && method === 'POST') {
      const body = readPostBody(req);
      if (!isAdminRequest(req)) return sendJSON(res, 403, { ok: false, error: 'Sem permissão.' });
      const adminUid = String(body.adminUid || '');
      const targetUid = String(body.targetUid || '');
      if (!adminUid || !targetUid) {
        return sendJSON(res, 400, { ok: false, error: 'adminUid e targetUid obrigatórios.' });
      }
      if (!MONITOR.has(adminUid)) MONITOR.set(adminUid, new Set());
      const set = MONITOR.get(adminUid);
      if (body.active) {
        set.add(targetUid);
        REPORTERS.add(targetUid);
      } else {
        set.delete(targetUid);
        let stillMonitored = false;
        for (const monitoredSet of MONITOR.values()) {
          if (monitoredSet.has(targetUid)) stillMonitored = true;
        }
        if (!stillMonitored && !VIEWERS.has(targetUid)) REPORTERS.delete(targetUid);
      }
      return sendJSON(res, 200, { ok: true });
    }

    // MONITOR ALL
    if (path === '/monitor-all' && method === 'POST') {
      const body = readPostBody(req);
      if (!isAdminRequest(req)) return sendJSON(res, 403, { ok: false, error: 'Sem permissão.' });
      const uid = String(body.adminUid || body.uid || body.userId || '');
      if (!uid) return sendJSON(res, 400, { ok: false, error: 'uid obrigatório.' });
      if (body.active) {
        VIEWERS.add(uid);
        for (const user of USERS.values()) {
          REPORTERS.add(String(user.userId || userKey(user.username)));
        }
      } else {
        VIEWERS.delete(uid);
        if (VIEWERS.size === 0 && MONITOR.size === 0) REPORTERS.clear();
      }
      return sendJSON(res, 200, { ok: true, active: Boolean(body.active), monitorAllActive: VIEWERS.size > 0 });
    }

    // REPORT
    if (path === '/report' && method === 'POST') {
      const body = readPostBody(req);
      if (!body.data || typeof body.data !== 'object') {
        return sendJSON(res, 400, { ok: false, error: 'data obrigatório.' });
      }
      cleanupReports();
      REPORTS.push({
        ts: Date.now(),
        type: String(body.reportType || 'all'),
        uid: String(body.data.uid || ''),
        user: String(body.data.user || ''),
        data: body.data
      });
      if (REPORTS.length > MAX_REPORTS) REPORTS.splice(0, REPORTS.length - MAX_REPORTS);
      return sendJSON(res, 200, { ok: true });
    }

    // ADMIN STATE
    if (path === '/admin/state' && method === 'GET') {
      if (!isAdminRequest(req)) return sendJSON(res, 403, { ok: false, error: 'Sem permissão.' });
      const users = [];
      for (const user of USERS.values()) {
        users.push({
          username: user.username,
          userId: user.userId,
          gameId: user.gameId,
          placeId: user.placeId,
          jobId: user.jobId,
          online: isOnline(user),
          banned: Boolean(user.banned),
          staff: isStaff(user.username)
        });
      }
      return sendJSON(res, 200, {
        ok: true,
        users,
        moderators: [...MODERATORS],
        admin: ADMIN,
        messages: MSGS.slice(-50),
        events: DAMAGE_EVENTS.slice(-50),
        damageToggleActive,
        friendsDamageEnabled,
        visualSyncActive,
        monitoring: [...MONITOR.entries()].map(([adminUid, targets]) => ({ adminUid, targets: [...targets] })),
        viewers: [...VIEWERS],
        clearEpoch,
        serverStartTime: startTime,
        online: onlineCount()
      });
    }

    return sendJSON(res, 404, { ok: false, error: 'Not found.' });
  } catch (error) {
    console.error('[INK SERVER]', error && error.stack ? error.stack : error);
    return sendJSON(res, 500, { ok: false, error: 'Erro interno.' });
  }
});

// Erros JSON/limite de corpo
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const tooLarge = error && (error.type === 'entity.too.large' || error.status === 413);
  const invalidJson = error instanceof SyntaxError && error.status === 400;
  const status = tooLarge ? 413 : (invalidJson ? 400 : 500);
  const message = tooLarge ? 'Corpo muito grande.' : (invalidJson ? 'JSON inválido.' : 'Erro interno.');
  return sendJSON(res, status, { ok: false, error: message });
});

app.listen(PORT, () => {
  console.log(`🌐 INK Global Chat na porta ${PORT}`);
  console.log(`👑 Admin principal: ${ADMIN}`);
  console.log(`🛡 Moderadores: ${[...MODERATORS].join(', ')}`);
  console.log('🔑 Chave administrativa carregada.');
  console.log('✅ Express + CORS — pronto para Render!');
});
