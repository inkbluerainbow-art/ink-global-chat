// INK GLOBAL CHAT - Server (Render)
// Node.js nativo: sem Express, sem CORS e sem dependências externas.
// Mantém TP por CFrame, comandos administrativos, dano e sincronização visual.

'use strict';

const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN = String(process.env.ADMIN_USERNAME || 'inkbluerainbow').trim().toLowerCase();
const KEY = String(process.env.ADMIN_API_KEY || 'inktale');

const ONLINE_TTL = 25000;
const PENDING_TTL = 30000;
const MAX_BODY = 1024 * 1024;
const MAX_MESSAGES = 250;
const MAX_PENDING = 30;
const MAX_DAMAGE_EVENTS = 200;
const MAX_VISUAL_EVENTS = 150;
const MAX_REPORTS = 200;
const REPORT_TTL = 15000;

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
const USERS = new Map();              // username em minúsculas -> dados do jogador
const PENDING = new Map();            // username em minúsculas -> ações privadas
const MONITOR = new Map();            // uid do administrador -> Set de uids monitorados
const VIEWERS = new Set();            // uids com Ver Todos ativo
const REPORTERS = new Set();          // uids autorizados a enviar relatórios
const REPORTS = [];

function isAdmin(name) {
  return String(name || '').trim().toLowerCase() === ADMIN;
}

function hasAdminKey(req) {
  const supplied = String(req.headers['x-admin-api-key'] || '');
  const expected = KEY;
  if (!supplied || supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

function isAdminRequest(req, sender) {
  return hasAdminKey(req) && (!sender || isAdmin(sender));
}

function sendJSON(res, statusCode, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-api-key',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function parseBody(req) {
  return new Promise((resolve) => {
    let body = '';
    let tooLarge = false;

    req.on('data', (chunk) => {
      if (tooLarge) return;
      body += chunk.toString('utf8');
      if (Buffer.byteLength(body, 'utf8') > MAX_BODY) {
        tooLarge = true;
        body = '';
      }
    });

    req.on('end', () => {
      if (tooLarge) return resolve({ __invalid: 'Corpo da requisição muito grande.' });
      try {
        const parsed = JSON.parse(body || '{}');
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch (_error) {
        resolve({ __invalid: 'JSON inválido.' });
      }
    });

    req.on('error', () => resolve({ __invalid: 'Falha ao ler requisição.' }));
  });
}

function readPostBody(req, res) {
  return parseBody(req).then((body) => {
    if (body && body.__invalid) {
      sendJSON(res, 400, { ok: false, error: body.__invalid });
      return null;
    }
    return body;
  });
}

function userKey(name) {
  return String(name || '').trim().toLowerCase();
}

function trackUser(username, userId) {
  const name = String(username || '').trim();
  if (!name) return null;

  const key = userKey(name);
  let user = USERS.get(key);
  if (!user) {
    user = {
      username: name,
      userId: String(userId || ''),
      lastSeen: Date.now(),
      banned: false
    };
    USERS.set(key, user);
  } else {
    user.username = name;
    if (userId !== undefined && userId !== null && String(userId) !== '') {
      user.userId = String(userId);
    }
    user.lastSeen = Date.now();
  }
  return user;
}

function findUserByName(name) {
  if (!name) return null;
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

function findUid(name) {
  const user = findUserByName(name);
  return user ? (user.userId || userKey(user.username)) : null;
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
  const valid = list.filter((action) => now - action.ts < PENDING_TTL);

  // As ações são entregues uma única vez; sem isso, o /ping repetia
  // Kill, Fling, TP e FreeCam a cada ciclo de consulta.
  PENDING.delete(key);
  return valid;
}

function normalizeCFrame(value) {
  if (!Array.isArray(value) || value.length < 12) return null;
  const components = value.slice(0, 12).map(Number);
  if (!components.every(Number.isFinite)) return null;
  return components;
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
    sendJSON(res, 400, { ok: false, error: `Especifique o jogador: /${type} Nome` });
    return;
  }
  const target = findUserByName(targetName);
  if (!target || !isOnline(target)) {
    sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado ou offline' });
    return;
  }
  if (userKey(target.username) === userKey(sender)) {
    sendJSON(res, 400, { ok: false, error: 'Este comando não pode ser enviado para você mesmo.' });
    return;
  }
  queueAction(target, type, data);
  const message = displayText || `${type}: ${target.username}`;
  addMessage('System', '0', message, true, false);
  sendJSON(res, 200, { ok: true, message });
}

function handleCommand(req, res, sender, senderId, body) {
  if (!isAdminRequest(req, sender)) {
    return sendJSON(res, 403, { ok: false, error: 'Sem permissão de admin' });
  }

  const text = String(body.message || '').trim().slice(0, 500);
  const parts = text.split(/\s+/);
  const command = (parts[0] || '').toLowerCase();
  const targetName = parts[1] || '';
  const target = findUserByName(targetName);

  if (['/punir', '/punicao', '/punish'].includes(command)) {
    if (!target || !isOnline(target)) return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado ou offline' });
    if (userKey(target.username) === userKey(sender)) return sendJSON(res, 400, { ok: false, error: 'Não é possível aplicar em você mesmo.' });
    queueAction(target, 'punish');
    const message = `Punição enviada: ${target.username}`;
    addMessage('System', '0', `⚠ ${target.username} recebeu uma punição`, true, false);
    return sendJSON(res, 200, { ok: true, message });
  }

  if (['/despunir', '/unpunish'].includes(command)) {
    if (!target) return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado' });
    queueAction(target, 'unpunish');
    const message = `Punição removida: ${target.username}`;
    addMessage('System', '0', `✅ Punição removida: ${target.username}`, true, false);
    return sendJSON(res, 200, { ok: true, message });
  }

  if (command === '/banir') {
    if (!target) return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado' });
    if (isAdmin(target.username)) return sendJSON(res, 400, { ok: false, error: 'Não é possível banir o administrador.' });
    target.banned = true;
    PENDING.delete(userKey(target.username));
    const message = `Banido do INK Global Chat: ${target.username}`;
    addMessage('System', '0', `🚫 ${target.username} banido`, true, false);
    return sendJSON(res, 200, { ok: true, message });
  }

  if (command === '/desbanir') {
    if (!target) return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado' });
    target.banned = false;
    PENDING.delete(userKey(target.username));
    const message = `Acesso ao INK Global Chat restaurado: ${target.username}`;
    addMessage('System', '0', `✅ ${target.username} desbanido`, true, false);
    return sendJSON(res, 200, { ok: true, message });
  }

  if (command === '/limpar' || command === '/clear') {
    clearEpoch++;
    MSGS.length = 0;
    const msg = addMessage(sender, senderId, '🗑 Chat limpo', true, true);
    return sendJSON(res, 200, { ok: true, msg, message: 'Chat limpo!' });
  }

  if (command === '/kill') return addTargetAction(sender, targetName, 'kill', null, res, `Kill enviado: ${targetName}`);
  if (command === '/fling') return addTargetAction(sender, targetName, 'fling', null, res, `Fling enviado: ${targetName}`);
  if (command === '/notools') return addTargetAction(sender, targetName, 'notools', null, res, `NoTools enviado: ${targetName}`);

  // TP preservado: recebe os 12 componentes enviados em body.data.cframe.
  // O CFrame representa a posição do ADMIN; a ação vai para o jogador escolhido.
  if (command === '/tp') {
    if (!targetName) return sendJSON(res, 400, { ok: false, error: 'Informe o jogador: /tp Nome' });
    if (!target || !isOnline(target)) return sendJSON(res, 404, { ok: false, error: 'Jogador não encontrado ou offline' });
    if (userKey(target.username) === userKey(sender)) return sendJSON(res, 400, { ok: false, error: 'Você não pode enviar TP para si mesmo.' });

    const cframe = normalizeCFrame(body.data && body.data.cframe);
    if (!cframe) {
      return sendJSON(res, 400, { ok: false, error: 'CFrame inválido: são necessários 12 números.' });
    }

    queueAction(target, 'tp', { cframe });
    const message = `TP enviado: ${target.username} vai para perto de você.`;
    addMessage('System', '0', `📍 ${target.username} recebeu o TP`, true, false);
    return sendJSON(res, 200, { ok: true, message });
  }

  if (command === '/freecam') {
    const minutes = Math.max(1, Math.min(60, parseInt(parts[2], 10) || 5));
    return addTargetAction(sender, targetName, 'freecam', { duration: minutes * 60 }, res, `FreeCam: ${targetName} (${minutes} min)`);
  }

  if (command === '/unfreecam') {
    return addTargetAction(sender, targetName, 'unfreecam', null, res, `FreeCam desativada: ${targetName}`);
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

  return sendJSON(res, 400, { ok: false, error: 'Comando desconhecido' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-admin-api-key'
    });
    return res.end();
  }

  try {
    // HEALTH
    if ((path === '/' || path === '/health') && method === 'GET') {
      return sendJSON(res, 200, {
        ok: true,
        name: 'INK Global Chat',
        online: onlineCount(),
        uptime: Date.now() - startTime
      });
    }

    // GET: mensagens, eventos, contagem e relatórios autorizados.
    if (path === '/get' && method === 'GET') {
      const queryUser = url.searchParams.get('user') || '';
      const queryUid = url.searchParams.get('uid') || '';
      if (queryUser) trackUser(queryUser, queryUid);

      cleanupReports();
      let monitorData = null;
      if (VIEWERS.has(queryUid)) monitorData = REPORTS.slice(-30);

      const monitored = MONITOR.get(queryUid);
      if (monitored && monitored.size) {
        const filtered = REPORTS.filter((report) => monitored.has(String(report.uid || '')));
        const merged = monitorData ? monitorData.slice() : [];
        for (const report of filtered) {
          if (!merged.some((item) => item.ts === report.ts && item.uid === report.uid)) merged.push(report);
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

    // SEND: mensagens públicas ou comandos do administrador.
    if (path === '/send' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;

      const sender = String(body.sender || '').trim();
      const senderId = String(body.senderId ?? '');
      const message = String(body.message || '').trim().slice(0, 500);
      if (!sender || !message) return sendJSON(res, 400, { ok: false, error: 'Campos sender e message são obrigatórios.' });

      trackUser(sender, senderId);
      if (Boolean(body.isCommand) || message.startsWith('/')) {
        return handleCommand(req, res, sender, senderId, { ...body, message });
      }

      const msg = addMessage(sender, senderId, message, false, false);
      return sendJSON(res, 200, { ok: true, msg });
    }

    // PING: presença, status de banimento e ações privadas.
    if (path === '/ping' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;

      const username = body.username || body.user;
      const uid = String(body.userId ?? body.uid ?? '');
      if (!username) return sendJSON(res, 400, { ok: false, error: 'username obrigatório' });

      const user = trackUser(username, uid);
      if (!user) return sendJSON(res, 400, { ok: false, error: 'username inválido' });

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

    // DAMAGE MODE: ativação administrativa do compartilhamento de dano.
    if (path === '/damage-mode' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;
      if (!isAdminRequest(req)) return sendJSON(res, 403, { ok: false, error: 'API key inválida' });

      damageToggleActive = Boolean(body.active);
      friendsDamageEnabled = body.friendsDamage !== undefined
        ? Boolean(body.friendsDamage)
        : damageToggleActive;
      return sendJSON(res, 200, { ok: true, damageToggleActive, friendsDamageEnabled });
    }

    // DAMAGE EVENT: aceita evento do admin ou de amigo quando o modo está ativo.
    if (path === '/damage-event' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;

      const source = String(body.source || '').trim();
      const mode = body.mode === 'friend' ? 'friend' : 'admin';
      const damage = Number(body.damage);
      if (!source || !Number.isFinite(damage) || damage <= 0) {
        return sendJSON(res, 400, { ok: false, error: 'Dados de dano inválidos.' });
      }

      if (mode === 'admin') {
        if (!isAdminRequest(req, source)) return sendJSON(res, 403, { ok: false, error: 'Ação administrativa não autorizada.' });
        if (!damageToggleActive) return sendJSON(res, 200, { ok: true, ignored: true });
      } else if (!friendsDamageEnabled) {
        return sendJSON(res, 200, { ok: true, ignored: true });
      }

      DAMAGE_EVENTS.push({ idx: ++dmgIdx, source, mode, damage, ts: Date.now() });
      if (DAMAGE_EVENTS.length > MAX_DAMAGE_EVENTS) DAMAGE_EVENTS.splice(0, DAMAGE_EVENTS.length - MAX_DAMAGE_EVENTS);
      return sendJSON(res, 200, { ok: true });
    }

    // VISUAL MODE: ativação administrativa da sincronização visual.
    if (path === '/visual-mode' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;
      if (!isAdminRequest(req)) return sendJSON(res, 403, { ok: false, error: 'API key inválida' });
      visualSyncActive = Boolean(body.active);
      return sendJSON(res, 200, { ok: true, visualSyncActive });
    }

    // VISUAL SYNC: recebe efeitos/animações do cliente administrador.
    if (path === '/visual-sync' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;

      const owner = String(body.user || '').trim();
      const visuals = body.visuals;
      if (!isAdminRequest(req, owner)) return sendJSON(res, 403, { ok: false, error: 'Ação visual não autorizada.' });
      if (!visualSyncActive) return sendJSON(res, 200, { ok: true, ignored: true, reason: 'visual sync desativado' });
      if (!owner || !visuals || typeof visuals !== 'object') return sendJSON(res, 400, { ok: false, error: 'visuals obrigatório.' });

      VISUAL_EVENTS.push({ idx: ++visualIdx, owner, visuals, ts: Date.now() });
      if (VISUAL_EVENTS.length > MAX_VISUAL_EVENTS) VISUAL_EVENTS.splice(0, VISUAL_EVENTS.length - MAX_VISUAL_EVENTS);
      return sendJSON(res, 200, { ok: true });
    }

    // MONITOR INDIVIDUAL.
    if (path === '/monitor' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;
      if (!isAdminRequest(req, ADMIN)) return sendJSON(res, 403, { ok: false, error: 'Sem permissão.' });

      const adminUid = String(body.adminUid || '');
      const targetUid = String(body.targetUid || '');
      if (!adminUid || !targetUid) return sendJSON(res, 400, { ok: false, error: 'adminUid e targetUid são obrigatórios.' });

      if (!MONITOR.has(adminUid)) MONITOR.set(adminUid, new Set());
      const set = MONITOR.get(adminUid);
      if (body.active) {
        set.add(targetUid);
        REPORTERS.add(targetUid);
      } else {
        set.delete(targetUid);
        let stillMonitored = false;
        for (const monitoredSet of MONITOR.values()) if (monitoredSet.has(targetUid)) stillMonitored = true;
        if (!stillMonitored && !VIEWERS.has(targetUid)) REPORTERS.delete(targetUid);
      }
      return sendJSON(res, 200, { ok: true });
    }

    // MONITOR ALL: recebe os formatos usados pelo Admin Chat e pelo ChatFriend.
    if (path === '/monitor-all' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;

      const uid = String(body.adminUid || body.uid || body.userId || '');
      if (!uid) return sendJSON(res, 400, { ok: false, error: 'uid obrigatório.' });

      if (body.active) {
        VIEWERS.add(uid);
        for (const user of USERS.values()) {
          const userUid = String(user.userId || userKey(user.username));
          REPORTERS.add(userUid);
        }
      } else {
        VIEWERS.delete(uid);
        if (VIEWERS.size === 0 && MONITOR.size === 0) REPORTERS.clear();
      }
      return sendJSON(res, 200, { ok: true, active: Boolean(body.active), monitorAllActive: VIEWERS.size > 0 });
    }

    // REPORT: relatório do estado do cliente, usado pelo monitoramento.
    if (path === '/report' && method === 'POST') {
      const body = await readPostBody(req, res);
      if (!body) return;
      if (!body.data || typeof body.data !== 'object') return sendJSON(res, 400, { ok: false, error: 'data obrigatório.' });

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

    // ADMIN STATE: usado pelo seletor de jogadores do painel.
    if (path === '/admin/state' && method === 'GET') {
      if (!isAdminRequest(req)) return sendJSON(res, 403, { ok: false, error: 'Sem permissão.' });

      const users = [];
      for (const user of USERS.values()) {
        users.push({
          username: user.username,
          userId: user.userId,
          online: isOnline(user),
          banned: Boolean(user.banned)
        });
      }

      return sendJSON(res, 200, {
        ok: true,
        users,
        messages: MSGS.slice(-50),
        events: DAMAGE_EVENTS.slice(-50),
        damageToggleActive,
        friendsDamageEnabled,
        visualSyncActive,
        monitoring: [...MONITOR.entries()].map(([adminUid, targets]) => ({ admin: adminUid, targets: [...targets] })),
        viewers: [...VIEWERS],
        clearEpoch,
        serverStartTime: startTime,
        online: onlineCount()
      });
    }

    return sendJSON(res, 404, { ok: false, error: 'Not found' });
  } catch (error) {
    console.error('[INK SERVER] Erro:', error && error.stack ? error.stack : error);
    return sendJSON(res, 500, { ok: false, error: 'Erro interno do servidor.' });
  }
});

server.listen(PORT, () => {
  console.log(`🌐 INK Global Chat na porta ${PORT}`);
  console.log(`👑 Admin: ${ADMIN}`);
  console.log('🔑 Chave administrativa carregada.');
  console.log('✅ Node.js nativo - sem dependências externas.');
});
