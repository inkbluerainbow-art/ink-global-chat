// INK GLOBAL CHAT - Server (Render)
const express = require('express');
const app = express();
app.use(express.json({limit: '64kb'}));

const ADMIN = 'inkbluerainbow';
const KEY = 'inktale';

let msgIdx = 0, evtIdx = 0, clearEp = 0;
const MSGS = [], EVTS = [], USERS = new Map(), PENDING = new Map();
const MONITOR = new Map();
const VIEWERS = new Set();
const REPORTERS = new Set();
const REPORTS = [];
const startTime = Date.now();

const MAX_MSGS = 250, MAX_REPORTS = 200;
const ONLINE_TTL = 20000, PENDING_TTL = 30000, REPORT_TTL = 15000;

function isAdmin(u) { return u === ADMIN; }

function trackUser(user, uid) {
    USERS.set(uid || user, {username: user, userId: uid, lastSeen: Date.now()});
}

function onlineCount() {
    let c = 0;
    for (const [, u] of USERS) if (Date.now() - u.lastSeen < ONLINE_TTL) c++;
    return c;
}

function addMsg(sender, senderId, text, isSystem) {
    msgIdx++;
    const m = {idx: msgIdx, sender, senderId, text: String(text).slice(0, 500), ts: Date.now(), isSystem: !!isSystem};
    MSGS.push(m);
    if (MSGS.length > MAX_MSGS) MSGS.shift();
    return m;
}

function getPending(uid) {
    const arr = PENDING.get(uid) || [];
    const now = Date.now();
    const valid = arr.filter(a => now - a.ts < PENDING_TTL);
    if (valid.length > 0) PENDING.set(uid, valid);
    else PENDING.delete(uid);
    return valid;
}

function addPending(uid, type, data) {
    if (!PENDING.has(uid)) PENDING.set(uid, []);
    PENDING.get(uid).push({type, data: data || null, ts: Date.now()});
}

function findUid(name) {
    for (const [uid, u] of USERS) if (u.username === name) return uid;
    return null;
}

function cleanupReports() {
    const now = Date.now();
    while (REPORTS.length > 0 && (now - REPORTS[0].ts > REPORT_TTL || REPORTS.length > MAX_REPORTS)) {
        REPORTS.shift();
    }
}

function shouldReport(uid) {
    return REPORTERS.has(uid);
}

// ============ ROUTES ============

app.get('/', (req, res) => {
    res.json({ok: true, name: 'INK Global Chat', online: onlineCount(), uptime: Date.now() - startTime});
});

app.get('/health', (req, res) => {
    res.json({ok: true, online: onlineCount(), messages: MSGS.length, uptime: Date.now() - startTime});
});

// GET messages + events + monitorData
app.get('/get', (req, res) => {
    const since = parseInt(req.query.since) || 0;
    const evtSince = parseInt(req.query.eventSince) || 0;
    const user = req.query.user || '';
    const uid = req.query.uid || '';
    if (user) trackUser(user, uid);

    const msgs = MSGS.filter(m => m.idx > since).slice(-50);
    const evts = EVTS.filter(e => e.idx > evtSince).slice(-50);

    let monitorData = null;
    cleanupReports();

    if (VIEWERS.has(uid)) {
        monitorData = REPORTS.slice(-30);
    }

    const monitors = MONITOR.get(uid);
    if (monitors && monitors.size > 0) {
        const filtered = REPORTS.filter(r => monitors.has(r.uid));
        if (monitorData) {
            for (const f of filtered) {
                if (!monitorData.find(m => m.ts === f.ts && m.uid === f.uid)) monitorData.push(f);
            }
        } else {
            monitorData = filtered.slice(-30);
        }
    }

    res.json({
        ok: true,
        messages: msgs,
        events: evts,
        monitorData: (monitorData && monitorData.length > 0) ? monitorData.slice(-30) : null,
        onlineCount: onlineCount(),
        clearEpoch: clearEp
    });
});

// SEND message or command
app.post('/send', (req, res) => {
    const {sender, senderId, message, isCommand} = req.body;
    if (!sender || !message) return res.status(400).json({ok: false, error: 'Missing fields'});
    trackUser(sender, senderId);

    const text = String(message).slice(0, 500);

    if (isCommand && text.startsWith('/')) {
        return handleCmd(sender, senderId, text, req, res);
    }

    const msg = addMsg(sender, senderId, text, false);
    res.json({ok: true, msg});
});

function handleCmd(sender, senderId, text, req, res) {
    const parts = text.split(' ');
    const cmd = parts[0].toLowerCase();
    const target = parts[1] || '';
    const tUid = findUid(target);
    const admin = isAdmin(sender);

    // ===== MODERAÇÃO =====
    if (['/punir','/punicao','/punish'].includes(cmd)) {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!target) return res.json({ok: false, error: 'Especifique jogador'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        addPending(tUid, 'punish');
        return res.json({ok: true, msg: addMsg(sender, senderId, `⚠ ${target} punido`, true), message: `Punição: ${target}`});
    }
    if (['/despunir','/unpunish'].includes(cmd)) {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        addPending(tUid, 'unpunish');
        return res.json({ok: true, msg: addMsg(sender, senderId, `✅ Punição removida: ${target}`, true), message: `Despunido: ${target}`});
    }
    if (cmd === '/banir') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (target === ADMIN) return res.json({ok: false, error: 'Não pode banir admin'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        addPending(tUid, 'ban');
        return res.json({ok: true, msg: addMsg(sender, senderId, `🚫 ${target} banido`, true), message: `Banido: ${target}`});
    }
    if (cmd === '/desbanir') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        addPending(tUid, 'unban');
        return res.json({ok: true, msg: addMsg(sender, senderId, `✅ ${target} desbanido`, true), message: `Desbanido: ${target}`});
    }
    if (cmd === '/limpar' || cmd === '/clear') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        clearEp++;
        MSGS.length = 0;
        msgIdx = 0;
        return res.json({ok: true, msg: addMsg(sender, senderId, '🗑 Chat limpo', true), message: 'Chat limpo!'});
    }

    // ===== AÇÕES =====
    if (cmd === '/kill') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        addPending(tUid, 'kill');
        return res.json({ok: true, msg: addMsg(sender, senderId, `💀 ${target} eliminado`, true), message: `Kill: ${target}`});
    }
    if (cmd === '/fling') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        addPending(tUid, 'fling');
        return res.json({ok: true, msg: addMsg(sender, senderId, `🌪 ${target} arremessado`, true), message: `Fling: ${target}`});
    }
    if (cmd === '/notools') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        addPending(tUid, 'notools');
        return res.json({ok: true, msg: addMsg(sender, senderId, `🔧 Tools removidas: ${target}`, true), message: `NoTools: ${target}`});
    }
    if (cmd === '/tp') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        const cf = (req.body.data && req.body.data.cframe) || null;
        addPending(tUid, 'tp', {cframe: cf});
        return res.json({ok: true, msg: addMsg(sender, senderId, `📍 ${target} teleportado`, true), message: `TP: ${target}`});
    }
    if (cmd === '/freecam') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        const min = parseInt(parts[2]) || 5;
        addPending(tUid, 'freecam', {duration: min * 60});
        return res.json({ok: true, msg: addMsg(sender, senderId, `🎥 FreeCam ${min}min: ${target}`, true), message: `FreeCam: ${target} (${min}min)`});
    }
    if (cmd === '/unfreecam') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        addPending(tUid, 'unfreecam');
        return res.json({ok: true, msg: addMsg(sender, senderId, `🛑 FreeCam removido: ${target}`, true), message: `UnFreeCam: ${target}`});
    }

    // ===== DANO =====
    if (cmd === '/dano') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        if (!tUid) return res.json({ok: false, error: 'Jogador não encontrado'});
        const dmg = parseInt(parts[2]) || 50;
        addPending(tUid, 'damage', {damage: dmg});
        return res.json({ok: true, msg: addMsg(sender, senderId, `💥 ${dmg} dano: ${target}`, true), message: `Dano: ${dmg} em ${target}`});
    }

    // ===== MENSAGEM ADMIN =====
    if (cmd === '/a') {
        if (!admin) return res.json({ok: false, error: 'Sem permissão'});
        return res.json({ok: true, msg: addMsg(sender, senderId, `[ADMIN] ${parts.slice(1).join(' ')}`, true)});
    }

    return res.json({ok: false, error: 'Comando desconhecido'});
}

// PING
app.post('/ping', (req, res) => {
    const {user, uid} = req.body;
    if (!user) return res.status(400).json({ok: false});
    trackUser(user, uid);

    const pending = getPending(uid);

    res.json({
        ok: true,
        onlineCount: onlineCount(),
        pendingActions: pending,
        banned: false,
        clearEpoch: clearEp,
        sendReport: shouldReport(uid)
    });
});

// MONITOR individual (Ver Tudo)
app.post('/monitor', (req, res) => {
    const {admin, adminUid, targetUid, active} = req.body;
    if (!isAdmin(admin)) return res.status(403).json({ok: false, error: 'Sem permissão'});

    if (!MONITOR.has(adminUid)) MONITOR.set(adminUid, new Set());
    const set = MONITOR.get(adminUid);

    if (active) {
        set.add(targetUid);
        REPORTERS.add(targetUid);
    } else {
        set.delete(targetUid);
        let still = false;
        for (const [, s] of MONITOR) if (s.has(targetUid)) still = true;
        if (!still && !VIEWERS.has(targetUid)) REPORTERS.delete(targetUid);
    }

    res.json({ok: true});
});

// MONITOR ALL (Ver Todos toggle)
app.post('/monitor-all', (req, res) => {
    const {adminUid, active} = req.body;

    if (active) {
        VIEWERS.add(adminUid);
        for (const [uid] of USERS) REPORTERS.add(uid);
    } else {
        VIEWERS.delete(adminUid);
        if (VIEWERS.size === 0 && MONITOR.size === 0) REPORTERS.clear();
    }

    res.json({ok: true, active: !!active});
});

// REPORT (client state)
app.post('/report', (req, res) => {
    const {reportType, data} = req.body;
    if (!data) return res.status(400).json({ok: false});

    cleanupReports();
    REPORTS.push({
        ts: Date.now(),
        type: reportType || 'all',
        uid: data.uid,
        user: data.user,
        data
    });

    res.json({ok: true});
});

// ADMIN STATE
app.get('/admin/state', (req, res) => {
    const apiKey = req.headers['x-admin-api-key'];
    if (apiKey !== KEY) return res.status(403).json({ok: false, error: 'Sem permissão'});

    const users = [];
    for (const [uid, u] of USERS) {
        users.push({
            username: u.username,
            userId: uid,
            online: Date.now() - u.lastSeen < ONLINE_TTL
        });
    }

    res.json({
        ok: true,
        users: users,
        messages: MSGS.slice(-50),
        events: EVTS.slice(-50),
        online: onlineCount(),
        monitoring: [...MONITOR.entries()].map(([k, v]) => ({admin: k, targets: [...v]})),
        viewers: [...VIEWERS],
        clearEpoch: clearEp,
        serverStartTime: startTime
    });
});

// 404
app.use((req, res) => {
    res.status(404).json({ok: false, error: 'Not found'});
});

// START
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🌐 INK Global Chat na porta ${PORT}`);
    console.log(`👑 Admin: ${ADMIN}`);
    console.log(`🔑 Key: ${KEY}`);
    console.log(`✅ Express rodando!`);
});
