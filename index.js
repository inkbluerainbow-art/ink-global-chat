'use strict';

// ============================================================
// INK GLOBAL CHAT | Render API
// ADMIN: inkbluerainbow
// ============================================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_USERNAME = 'inkbluerainbow';

// Configure ADMIN_API_KEY na aba Environment do Render.
const ADMIN_API_KEY = String(process.env.ADMIN_API_KEY || '');

// Arquivo de dados.
// ATENÇÃO: no plano grátis do Render o disco é temporário. Bans e punições
// são apagados quando o serviço reinicia ou faz novo deploy.
const DATA_FILE = process.env.DATA_FILE ||
  path.join(__dirname, 'ink-chat-data.json');

const MAX_MESSAGES = 250;
const MAX_BODY_BYTES = 32 * 1024;
const ONLINE_TTL_MS = 20_000;
const MESSAGE_COOLDOWN_MS = 900;

const serverStartTime = Date.now();

let messages = [];
let nextMessageId = 1;
let clearEpoch = 0; // aumenta a cada /limpar; os clientes limpam a tela quando muda

const onlineUsers = new Map();
const lastMessageAt = new Map();

let moderation = {
  bans: {},
  mutes: {}
};

let saveQueue = Promise.resolve();

// Evita que um erro solto derrube o servidor.
process.on('unhandledRejection', error => {
  console.error('[INK Chat] Promessa rejeitada:', error);
});
process.on('uncaughtException', error => {
  console.error('[INK Chat] Erro não tratado:', error);
});

// ============================================================
// UTILITÁRIOS
// ============================================================

function normalizeName(value) {
  return String(value || '').trim().toLowerCase();
}

// Somente inkbluerainbow é administrador.
function isPrivileged(username) {
  return normalizeName(username) === ADMIN_USERNAME;
}

function safeKeyEquals(received) {
  if (!ADMIN_API_KEY || !received) return false;

  const a = Buffer.from(String(received));
  const b = Buffer.from(ADMIN_API_KEY);

  return a.length === b.length &&
    crypto.timingSafeEqual(a, b);
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);

  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-api-key'
  });

  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;

    req.setEncoding('utf8');

    req.on('data', chunk => {
      size += Buffer.byteLength(chunk);

      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(
          new Error('Corpo da requisição muito grande.'),
          { statusCode: 413 }
        ));

        req.destroy();
        return;
      }

      raw += chunk;
    });

    req.on('end', () => {
      if (!raw) return resolve({});

      try {
        const parsed = JSON.parse(raw);

        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed)
        ) {
          throw new Error('JSON deve ser um objeto.');
        }

        resolve(parsed);
      } catch (error) {
        reject(Object.assign(
          new Error('JSON inválido.'),
          { statusCode: 400 }
        ));
      }
    });

    req.on('error', reject);
  });
}

// ============================================================
// MENSAGENS
// ============================================================

function addMessage(sender, senderId, message, isCommand = false) {
  const entry = {
    id: nextMessageId++,
    sender: String(sender || 'Unknown'),
    senderId: String(senderId || ''),
    message: String(message || ''),
    isCommand: Boolean(isCommand),
    timestamp: Date.now()
  };

  messages.push(entry);

  if (messages.length > MAX_MESSAGES) {
    messages = messages.slice(-MAX_MESSAGES);
  }

  return entry;
}

// ============================================================
// SALVAMENTO DOS BANIMENTOS E PUNIÇÕES
// ============================================================

function persistState() {
  const snapshot = JSON.stringify({
    moderation
  }, null, 2);

  saveQueue = saveQueue
    .catch(() => {})
    .then(async () => {
      const directory = path.dirname(DATA_FILE);

      await fs.promises.mkdir(directory, {
        recursive: true
      });

      const tempFile = `${DATA_FILE}.tmp`;

      await fs.promises.writeFile(
        tempFile,
        snapshot,
        'utf8'
      );

      await fs.promises.rename(
        tempFile,
        DATA_FILE
      );
    })
    .catch(error => {
      console.error(
        '[INK Chat] Não foi possível salvar moderação:',
        error.message
      );
    });

  return saveQueue;
}

async function loadState() {
  try {
    const raw = await fs.promises.readFile(
      DATA_FILE,
      'utf8'
    );

    const saved = JSON.parse(raw);

    if (saved && saved.moderation) {
      moderation = {
        bans: saved.moderation.bans || {},
        mutes: saved.moderation.mutes || {}
      };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(
        '[INK Chat] Estado salvo não pôde ser carregado:',
        error.message
      );
    }
  }
}

// ============================================================
// IDENTIFICAÇÃO DOS JOGADORES
// ============================================================

function findOnlineTarget(nick) {
  const wanted = normalizeName(nick);

  for (const user of onlineUsers.values()) {
    if (
      normalizeName(user.username) === wanted ||
      String(user.userId) === String(nick)
    ) {
      return user;
    }
  }

  return null;
}

// Procura o alvo entre os online e, se não achar, entre quem já falou no chat
// (assim dá para punir um amigo que falou algo e saiu em seguida).
function findKnownTarget(nick) {
  const online = findOnlineTarget(nick);
  if (online) return online;

  const wanted = normalizeName(nick);

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];

    if (m.sender === 'System') continue;

    if (
      normalizeName(m.sender) === wanted ||
      (m.senderId && String(m.senderId) === String(nick))
    ) {
      return { username: m.sender, userId: m.senderId };
    }
  }

  return null;
}

function targetKeys(nick, onlineTarget) {
  const keys = [
    `name:${normalizeName(onlineTarget?.username || nick)}`
  ];

  const id = onlineTarget?.userId;

  if (
    id !== undefined &&
    id !== null &&
    String(id) !== ''
  ) {
    keys.push(`id:${String(id)}`);
  }

  if (/^\d+$/.test(String(nick))) {
    keys.push(`id:${String(nick)}`);
  }

  return [...new Set(keys)];
}

// ============================================================
// VERIFICAÇÃO DE BAN
// ============================================================

function getBan(username, userId) {
  const nameKey = `name:${normalizeName(username)}`;

  const idKey = userId
    ? `id:${String(userId)}`
    : '';

  return moderation.bans[nameKey] ||
    (idKey && moderation.bans[idKey]) ||
    null;
}

// ============================================================
// VERIFICAÇÃO DE PUNIÇÃO
// ============================================================

function getMute(username, userId) {
  const now = Date.now();

  const nameKey = `name:${normalizeName(username)}`;

  const idKey = userId
    ? `id:${String(userId)}`
    : '';

  const mute = moderation.mutes[nameKey] ||
    (idKey && moderation.mutes[idKey]) ||
    null;

  if (mute && Number(mute.until) <= now) {
    delete moderation.mutes[nameKey];

    if (idKey) {
      delete moderation.mutes[idKey];
    }

    persistState();

    return null;
  }

  return mute;
}

// ============================================================
// LEITURA DOS COMANDOS
// ============================================================

// A barra "/" é obrigatória: antes ela era opcional e uma mensagem
// normal como "ban fulano" era tratada como comando de admin.
function parseCommand(message) {
  const text = String(message || '').trim();

  // /limpar (ou /clear): não precisa de nick.
  if (/^\/(limpar|clear)\s*$/i.test(text)) {
    return { action: 'limpar', nick: null, amount: undefined };
  }

  const match = text.match(
    /^\/(ban|unban|punição|punicao|despunir|unpunicao|unpunição)\s+(\S+)(?:\s+(\d+))?\s*$/i
  );

  if (!match) return null;

  let action = match[1].toLowerCase();

  if (action === 'punição') action = 'punicao';
  if (action === 'unpunicao' || action === 'unpunição') action = 'despunir';

  return {
    action,
    nick: match[2],
    amount: match[3]
  };
}

// ============================================================
// EXECUÇÃO DOS COMANDOS ADMINISTRATIVOS
// ============================================================

async function executeCommand(command, sender) {

  // ----------------------------------------------------------
  // LIMPAR CHAT (para todos)
  // ----------------------------------------------------------

  if (command.action === 'limpar') {
    messages = [];
    clearEpoch += 1;

    const marker = addMessage('System', 0, `Chat limpo por ${sender}.`, true);
    marker.clear = true; // os clientes limpam a tela ao ver esta mensagem

    return {
      ok: true,
      cleared: true,
      stored: messages.length, // mensagens que sobraram no servidor (só a de aviso)
      message: 'Chat limpo para todos.'
    };
  }

  const onlineTarget = findKnownTarget(command.nick);

  const username = onlineTarget?.username ||
    command.nick;

  const keys = targetKeys(
    command.nick,
    onlineTarget
  );

  // Impede punir o administrador principal.
  if (normalizeName(username) === ADMIN_USERNAME) {
    return {
      ok: false,
      statusCode: 400,
      error: 'O administrador principal não pode ser punido.'
    };
  }

  // ----------------------------------------------------------
  // BAN PERMANENTE
  // ----------------------------------------------------------

  if (command.action === 'ban') {
    const record = {
      username,
      userId: onlineTarget?.userId
        ? String(onlineTarget.userId)
        : null,
      by: sender,
      at: Date.now()
    };

    for (const key of keys) {
      moderation.bans[key] = record;
    }

    await persistState();

    const result =
      `${username} foi banido do INK Global Chat por ${sender}.`;

    addMessage('System', 0, result, true);

    return {
      ok: true,
      message: `${username} foi banido do chat.`
    };
  }

  // ----------------------------------------------------------
  // UNBAN
  // ----------------------------------------------------------

  if (command.action === 'unban') {
    let removed = false;

    for (const key of keys) {
      if (moderation.bans[key]) {
        delete moderation.bans[key];
        removed = true;
      }
    }

    for (const [key, record] of Object.entries(moderation.bans)) {
      if (
        normalizeName(record.username) ===
        normalizeName(command.nick)
      ) {
        delete moderation.bans[key];
        removed = true;
      }
    }

    await persistState();

    const result = removed
      ? `${username} foi desbanido do chat.`
      : `${username} não estava banido.`;

    addMessage('System', 0, result, true);

    return {
      ok: true,
      message: result
    };
  }

  // ----------------------------------------------------------
  // REMOVER PUNIÇÃO
  // ----------------------------------------------------------

  if (command.action === 'despunir') {
    let removed = false;

    for (const key of keys) {
      if (moderation.mutes[key]) {
        delete moderation.mutes[key];
        removed = true;
      }
    }

    for (const [key, record] of Object.entries(moderation.mutes)) {
      if (
        normalizeName(record.username) ===
        normalizeName(command.nick)
      ) {
        delete moderation.mutes[key];
        removed = true;
      }
    }

    await persistState();

    const result = removed
      ? `${username} teve a punição removida e já pode falar de novo.`
      : `${username} não estava punido.`;

    addMessage('System', 0, result, true);

    return {
      ok: true,
      message: result
    };
  }

  // ----------------------------------------------------------
  // PUNIÇÃO TEMPORÁRIA
  // ----------------------------------------------------------

  if (command.action === 'punicao') {
    const minutes = Number(command.amount);

    if (
      !Number.isSafeInteger(minutes) ||
      minutes < 1
    ) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Use /punicao Nick 1. O número representa minutos.'
      };
    }

    const durationMs = minutes * 60_000;

    if (
      !Number.isSafeInteger(durationMs) ||
      Date.now() + durationMs > 8.64e15
    ) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Número de minutos muito alto.'
      };
    }

    const until = Date.now() + durationMs;

    const record = {
      username,
      userId: onlineTarget?.userId
        ? String(onlineTarget.userId)
        : null,
      by: sender,
      at: Date.now(),
      until,
      minutes
    };

    for (const key of keys) {
      moderation.mutes[key] = record;
    }

    await persistState();

    addMessage(
      'System',
      0,
      `${username} recebeu punição de ${minutes} minuto(s) e não poderá enviar mensagens até o fim do prazo.`,
      true
    );

    return {
      ok: true,
      message: `${username} está sem poder enviar mensagens por ${minutes} minuto(s).`
    };
  }

  return {
    ok: false,
    statusCode: 400,
    error: 'Comando desconhecido.'
  };
}

// ============================================================
// ROTAS DO SERVIDOR
// ============================================================

async function handleRequest(req, res) {

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-admin-api-key'
    });

    return res.end();
  }

  const url = new URL(
    req.url,
    `http://${req.headers.host || 'localhost'}`
  );

  // Monitores de uptime (como o UptimeRobot) costumam usar HEAD.
  const isRead = req.method === 'GET' || req.method === 'HEAD';

  // ----------------------------------------------------------
  // RAIZ / HEALTH
  // ----------------------------------------------------------

  if (
    isRead &&
    (url.pathname === '/' || url.pathname === '/health')
  ) {
    return sendJson(res, 200, {
      ok: true,
      service: 'INK Global Chat'
    });
  }

  // ----------------------------------------------------------
  // GET CHAT
  // ----------------------------------------------------------

  if (
    isRead &&
    url.pathname === '/get'
  ) {
    const now = Date.now();

    for (const [key, user] of onlineUsers.entries()) {
      if (now - user.lastSeen > ONLINE_TTL_MS) {
        onlineUsers.delete(key);
      }
    }

    return sendJson(res, 200, {
      messages,
      activeCount: onlineUsers.size,
      serverStartTime,
      clearEpoch
    });
  }

  // ----------------------------------------------------------
  // ESTADO PARA O PAINEL DO ADMIN (amigos, banidos e punidos)
  // ----------------------------------------------------------

  if (
    req.method === 'GET' &&
    url.pathname === '/admin/state'
  ) {
    if (!safeKeyEquals(req.headers['x-admin-api-key'])) {
      return sendJson(res, 401, {
        ok: false,
        error: 'Chave administrativa ausente ou inválida.'
      });
    }

    const now = Date.now();
    const people = new Map();

    for (const user of onlineUsers.values()) {
      people.set(normalizeName(user.username), {
        username: user.username,
        userId: String(user.userId || ''),
        online: now - user.lastSeen <= ONLINE_TTL_MS
      });
    }

    for (const m of messages) {
      if (m.sender === 'System') continue;

      const key = normalizeName(m.sender);

      if (!people.has(key)) {
        people.set(key, {
          username: m.sender,
          userId: String(m.senderId || ''),
          online: false
        });
      }
    }

    const users = [...people.values()]
      .filter(u => !isPrivileged(u.username))
      .map(u => ({
        ...u,
        banned: Boolean(getBan(u.username, u.userId)),
        muted: Boolean(getMute(u.username, u.userId))
      }))
      .sort((a, b) =>
        Number(b.online) - Number(a.online) ||
        a.username.localeCompare(b.username)
      );

    const seenBans = new Set();
    const bans = [];

    for (const record of Object.values(moderation.bans)) {
      const key = normalizeName(record.username);
      if (seenBans.has(key)) continue;
      seenBans.add(key);
      bans.push({ username: record.username });
    }

    const seenMutes = new Set();
    const mutes = [];

    for (const record of Object.values(moderation.mutes)) {
      const key = normalizeName(record.username);
      if (seenMutes.has(key) || Number(record.until) <= now) continue;
      seenMutes.add(key);
      mutes.push({
        username: record.username,
        minutesLeft: Math.max(
          1,
          Math.ceil((Number(record.until) - now) / 60_000)
        )
      });
    }

    return sendJson(res, 200, { ok: true, users, bans, mutes });
  }

  // ----------------------------------------------------------
  // PING
  // ----------------------------------------------------------

  if (
    req.method === 'POST' &&
    url.pathname === '/ping'
  ) {
    try {
      const body = await readJson(req);

      const username = String(
        body.username || ''
      ).trim().slice(0, 32);

      const userId = String(
        body.userId || ''
      ).trim().slice(0, 24);

      if (!username) {
        return sendJson(res, 400, {
          ok: false,
          error: 'Nome inválido.'
        });
      }

      if (!isPrivileged(username) && getBan(username, userId)) {
        return sendJson(res, 403, {
          ok: false,
          banned: true,
          error: 'Você está banido do INK Global Chat.'
        });
      }

      onlineUsers.set(
        normalizeName(username),
        {
          username,
          userId,
          lastSeen: Date.now()
        }
      );

      return sendJson(res, 200, {
        ok: true,
        activeCount: onlineUsers.size
      });

    } catch (error) {
      return sendJson(
        res,
        error.statusCode || 400,
        {
          ok: false,
          error: error.message
        }
      );
    }
  }

  // ----------------------------------------------------------
  // SEND
  // ----------------------------------------------------------

  if (
    req.method === 'POST' &&
    url.pathname === '/send'
  ) {
    try {
      const body = await readJson(req);

      const sender = String(
        body.sender || ''
      ).trim().slice(0, 32);

      const senderId = String(
        body.senderId || ''
      ).trim().slice(0, 24);

      const message = String(
        body.message || ''
      ).trim();

      if (!sender || !message) {
        return sendJson(res, 400, {
          ok: false,
          error: 'Remetente ou mensagem vazia.'
        });
      }

      if (message.length > 500) {
        return sendJson(res, 413, {
          ok: false,
          error: 'A mensagem ultrapassou 500 caracteres.'
        });
      }

      // ------------------------------------------------------
      // COMANDOS ADMINISTRATIVOS
      // ------------------------------------------------------

      const command = parseCommand(message);

      if (command) {

        if (!safeKeyEquals(
          req.headers['x-admin-api-key']
        )) {
          return sendJson(res, 401, {
            ok: false,
            error: 'Chave administrativa ausente ou inválida.'
          });
        }

        if (!isPrivileged(sender)) {
          return sendJson(res, 403, {
            ok: false,
            error: 'Somente inkbluerainbow pode executar comandos administrativos.'
          });
        }

        const result = await executeCommand(
          command,
          sender
        );

        return sendJson(
          res,
          result.statusCode || 200,
          result
        );
      }

      // ------------------------------------------------------
      // COMANDOS DESCONHECIDOS
      // ------------------------------------------------------

      if (message.startsWith('/')) {
        return sendJson(res, 400, {
          ok: false,
          error: 'Comando desconhecido. Use /ban, /unban, /punicao, /despunir ou /limpar.'
        });
      }

      // ------------------------------------------------------
      // VERIFICAR BAN
      // ------------------------------------------------------

      const ban = getBan(
        sender,
        senderId
      );

      if (ban) {
        return sendJson(res, 403, {
          ok: false,
          error: 'Você está banido do INK Global Chat.'
        });
      }

      // ------------------------------------------------------
      // VERIFICAR PUNIÇÃO
      // ------------------------------------------------------

      const mute = getMute(
        sender,
        senderId
      );

      if (mute) {
        const remaining = Math.max(
          1,
          Math.ceil(
            (Number(mute.until) - Date.now()) / 60_000
          )
        );

        return sendJson(res, 403, {
          ok: false,
          error: `Você está de punição. Restam aproximadamente ${remaining} minuto(s).`
        });
      }

      // ------------------------------------------------------
      // ANTI-SPAM
      // ------------------------------------------------------

      const userKey = normalizeName(sender);
      const now = Date.now();

      const last = lastMessageAt.get(userKey) || 0;

      if (now - last < MESSAGE_COOLDOWN_MS) {
        return sendJson(res, 429, {
          ok: false,
          error: 'Aguarde antes de enviar outra mensagem.'
        });
      }

      lastMessageAt.set(userKey, now);

      addMessage(
        sender,
        senderId,
        message,
        false
      );

      return sendJson(res, 200, {
        ok: true
      });

    } catch (error) {
      return sendJson(
        res,
        error.statusCode || 400,
        {
          ok: false,
          error: error.message || 'Erro ao processar mensagem.'
        }
      );
    }
  }

  // ----------------------------------------------------------
  // ROTA NÃO ENCONTRADA
  // ----------------------------------------------------------

  return sendJson(res, 404, {
    ok: false,
    error: 'Rota não encontrada.'
  });
}

// ============================================================
// INICIAR SERVIDOR
// ============================================================

loadState().finally(() => {

  const server = http.createServer(
    (req, res) => {
      handleRequest(req, res).catch(error => {

        console.error(
          '[INK Chat] Erro inesperado:',
          error
        );

        if (!res.headersSent) {
          sendJson(res, 500, {
            ok: false,
            error: 'Erro interno do servidor.'
          });
        } else {
          res.end();
        }

      });
    }
  );

  server.listen(PORT, '0.0.0.0', () => {

    console.log(
      `[INK Chat] API online na porta ${PORT}.`
    );

    if (!ADMIN_API_KEY) {
      console.warn(
        '[INK Chat] ADMIN_API_KEY não configurada: comandos administrativos estão desativados.'
      );
    }

  });

});
