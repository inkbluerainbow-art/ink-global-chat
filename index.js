// INK GLOBAL CHAT - Server (Render)
const express = require('express');
const app = express();
app.use(express.json({ limit: '64kb' }));

const ADMIN = process.env.ADMIN_USERNAME || 'inkbluerainbow';
const KEY = process.env.ADMIN_API_KEY || 'inktale';

let msgIdx = 0, evtIdx = 0, clearEp = 0;
const MSGS = [], EVTS = [], USERS = new Map(), PENDING = new Map();
const BANS = new Map();       // uid -> { username, userId, ts }
const MUTES = new Map();      // uid -> { username, userId, until }
const MONITOR = new Map();    // viewerUid -> Set(targetUid)
const VIEWERS = new Set();    // admin uids with global monitor-all
const REPORTERS = new Set();  // uids that must send reports
const REPORTS = [];           // recent client state reports (not pushed to chat)
const startTime = Date.now();

const MAX_MSGS = 250, MAX_REPORTS = 200;
const ONLINE_TTL = 20000, PENDING_TTL = 30000, REPORT_TTL = 15000;

function isAdminName(u) { return u === ADMIN; }
function isAdminReq(r) { return r.headers['x-admin-api-key'] === KEY; }

function trackUser(user, uid) {
    if (!user) return;
    const key = String(uid || user);
    USERS.set(key, { username: String(user), userId: uid || key, lastSeen: Date.now() });
}

function onlineCount() {
    let c = 0;
    const now = Date.now();
    for (const [, u] of USERS) if (now - u.lastSeen < ONLINE_TTL) c++;
    return c;
}

function addMsg(sender, senderId, text, isSystem, isCommand) {
    msgIdx++;
    const m = {
        id: msgIdx,
        idx: msgIdx,
        sender: String(sender),
        senderId: senderId ?? 0,
        message: String(text).slice(0, 500),
        text: String(text).slice(0, 500),
        ts: Date.now(),
        isSystem: !!isSystem,
        isCommand: !!isCommand
    };
    MSGS.push(m);
    if (MSGS.length > MAX_MSGS) MSGS.shift();
    return m;
}

function getPending(uid) {
    const key = String(uid || '');
    const arr = PENDING.get(key) || [];
    const now = Date.now();
    const valid = arr.filter(a => now - a.ts < PENDING_TTL);
    if (valid.length > 0) PENDING.set(key, valid);
    else PENDING.delete(key);
    return valid;
}

function addPending(uid, type, data) {
    if (!uid) return;
    const key = String(uid);
    if (!PENDING.has(key)) PENDING.set(key, []);
    PENDING.get(key).push({ type, data: data || null, ts: Date.now() });
}

function findUserEntry(name) {
    const lower = String(name || '').toLowerCase();
    for (const [uid, u] of USERS) {
        if (String(u.username).toLowerCase() === lower) return { uid, user: u };
    }
    return null;
}

function cleanupMutes() {
    const now = Date.now();
    for (const [uid, m] of MUTES.entries()) {
        if (m.until <= now) MUTES.delete(uid);
    }
}

function cleanupReports() {
    const now = Date.now();
    while (REPORTS.length > 0 && (now - REPORTS[0].ts > REPORT_TTL || REPORTS.length > MAX_REPORTS)) {
        REPORTS.shift();
    }
}

function recomputeReporters() {
    REPORTERS.clear();
    if (VIEWERS.size > 0) {
        for (const [uid] of USERS) REPORTERS.add(uid);
        return;
    }
    for (const [, targets] of MONITOR.entries()) {
        for (const tUid of targets) REPORTERS.add(tUid);
    }
}

function shouldReport(uid) {
    return REPORTERS.has(String(uid || ''));
}

// ============ ROUTES ============

app.get('/', (req, res) => res.json({ ok: true, name: 'INK Global Chat', online: onlineCount() }));
app.get('/health', (req, res) => res.json({ ok: true, online: onlineCount() }));

// GET messages + events (sem vazar telemetria de monitor para o chat)
app.get('/get', (req, res) => {
    const since = parseInt(req.query.since, 10) || 0;
    const evtSince = parseInt(req.query.eventSince, 10) || 0;
    const user = req.query.user || '';
    const uid = req.query.uid || '';
    if (user) trackUser(user, uid);

    cleanupMutes();
    cleanupReports();

    const msgs = MSGS.filter(m => m.idx > since).slice(-50);
    const evts = EVTS.filter(e => e.idx > evtSince).slice(-50);

    res.json({
        ok: true,
        messages: msgs,
        events: evts,
        activeCount: onlineCount(),
        onlineCount: onlineCount(),
        clearEpoch: clearEp,
        serverStartTime: startTime
    });
});

// SEND message or command
app.post('/send', (req, res) => {
    const body = req.body || {};
    const sender = body.sender;
    const senderId = body.senderId;
    const message = body.message;
    const isCommand = body.isCommand;

    if (!sender || !message) return res.status(400).json({ ok: false, error: 'Missing fields' });
    const uid = String(senderId || sender);
    trackUser(sender, uid);
    cleanupMutes();

    const text = String(message).slice(0, 500);
    const cmdMode = isCommand || text.startsWith('/');

    if (BANS.has(uid) && !cmdMode) {
        return res.status(403).json({ ok: false, error: 'Você está banido do chat.' });
    }

    const mute = MUTES.get(uid);
    if (mute && mute.until > Date.now() && !cmdMode) {
        const mins = Math.max(1, Math.ceil((mute.until - Date.now()) / 60000));
        return res.status(429).json({ ok: false, error: `Punido por mais ${mins} min.` });
    }

    if (cmdMode && text.startsWith('/')) return handleCmd(sender, uid, text, req, res);

    const msg = addMsg(sender, uid, text, false, false);
    res.json({ ok: true, msg });
});

function handleCmd(sender, senderId, text, req, res) {
    const parts = text.trim().split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase();
    const target = parts[1] || '';
    const admin = isAdminName(sender) || isAdminReq(req);

    if (!admin) {
        return res.status(403).json({ ok: false, error: 'Sem permissão' });
    }

    const found = findUserEntry(target);
    const tUid = found ? found.uid : null;
    const tName = found ? found.user.username : target;

    // ===== MODERAÇÃO =====
    if (['/punir', '/punicao', '/punish'].includes(cmd)) {
        if (!target) return res.json({ ok: false, error: 'Especifique jogador' });
        const minutes = Math.max(1, parseInt(parts[2], 10) || 5);
        const targetKey = tUid || target;
        MUTES.set(targetKey, { username: tName, userId: targetKey, until: Date.now() + minutes * 60000 });
        addPending(tUid, 'punish', { minutes });
        const msg = addMsg('System', 0, `⚠ ${tName} punido por ${minutes} min`, true, true);
        return res.json({ ok: true, msg, message: `Punição: ${tName} (${minutes}m)` });
    }

    if (['/despunir', '/unpunish'].includes(cmd)) {
        if (!target) return res.json({ ok: false, error: 'Especifique jogador' });
        for (const [k, v] of MUTES.entries()) {
            if (k === tUid || v.username.toLowerCase() === target.toLowerCase()) MUTES.delete(k);
        }
        addPending(tUid, 'unpunish');
        const msg = addMsg('System', 0, `✅ Punição removida: ${tName}`, true, true);
        return res.json({ ok: true, msg, message: `Despunido: ${tName}` });
    }

    if (['/ban', '/banir'].includes(cmd)) {
        if (target.toLowerCase() === ADMIN.toLowerCase()) return res.json({ ok: false, error: 'Não pode banir admin' });
        if (!tUid) return res.json({ ok: false, error: 'Jogador não encontrado' });
        BANS.set(tUid, { username: tName, userId: tUid, ts: Date.now() });
        addPending(tUid, 'ban');
        const msg = addMsg('System', 0, `🚫 ${tName} banido`, true, true);
        return res.json({ ok: true, msg, message: `Banido: ${tName}` });
    }

    if (['/unban', '/desbanir'].includes(cmd)) {
        if (!target) return res.json({ ok: false, error: 'Especifique jogador' });
        for (const [k, v] of BANS.entries()) {
            if (k === tUid || v.username.toLowerCase() === target.toLowerCase()) BANS.delete(k);
        }
        addPending(tUid, 'unban');
        const msg = addMsg('System', 0, `✅ ${tName} desbanido`, true, true);
        return res.json({ ok: true, msg, message: `Desbanido: ${tName}` });
    }

    if (cmd === '/limpar' || cmd === '/clear') {
        clearEp++;
        MSGS.length = 0;
        msgIdx = 0;
        const msg = addMsg('System', 0, '🗑 Chat limpo', true, true);
        return res.json({ ok: true, cleared: true, msg, message: 'Chat limpo!' });
    }

    // ===== AÇÕES =====
    if (cmd === '/kill') {
        if (!tUid) return res.json({ ok: false, error: 'Jogador não encontrado' });
        addPending(tUid, 'kill');
        const msg = addMsg('System', 0, `💀 ${tName} eliminado`, true, true);
        return res.json({ ok: true, msg, message: `Kill: ${tName}` });
    }

    if (cmd === '/fling') {
        if (!tUid) return res.json({ ok: false, error: 'Jogador não encontrado' });
        addPending(tUid, 'fling');
        const msg = addMsg('System', 0, `🌪 ${tName} arremessado`, true, true);
        return res.json({ ok: true, msg, message: `Fling: ${tName}` });
    }

    if (cmd === '/notools') {
        if (!tUid) return res.json({ ok: false, error: 'Jogador não encontrado' });
        addPending(tUid, 'notools');
        const msg = addMsg('System', 0, `🔧 Tools removidas: ${tName}`, true, true);
        return res.json({ ok: true, msg, message: `NoTools: ${tName}` });
    }

    if (cmd === '/tp') {
        if (!tUid) return res.json({ ok: false, error: 'Jogador não encontrado' });
        const cf = (req.body.data && req.body.data.cframe) || null;
        addPending(tUid, 'tp', { cframe: cf });
        const msg = addMsg('System', 0, `📍 ${tName} teleportado`, true, true);
        return res.json({ ok: true, msg, message: `TP: ${tName}` });
    }

    if (cmd === '/freecam') {
        if (!tUid) return res.json({ ok: false, error: 'Jogador não encontrado' });
        const min = parseInt(parts[2], 10) || 5;
        addPending(tUid, 'freecam', { duration: min * 60 });
        const msg = addMsg('System', 0, `🎥 FreeCam ${min}min: ${tName}`, true, true);
        return res.json({ ok: true, msg, message: `FreeCam: ${tName} (${min}min)` });
    }

    if (cmd === '/unfreecam') {
        if (!tUid) return res.json({ ok: false, error: 'Jogador não encontrado' });
        addPending(tUid, 'unfreecam');
        const msg = addMsg('System', 0, `🛑 FreeCam removido: ${tName}`, true, true);
        return res.json({ ok: true, msg, message: `UnFreeCam: ${tName}` });
    }

    if (cmd === '/dano') {
        if (!tUid) return res.json({ ok: false, error: 'Jogador não encontrado' });
        const dmg = parseInt(parts[2], 10) || 50;
        addPending(tUid, 'damage', { damage: dmg });
        const msg = addMsg('System', 0, `💥 ${dmg} dano: ${tName}`, true, true);
        return res.json({ ok: true, msg, message: `Dano: ${dmg} em ${tName}` });
    }

    if (cmd === '/a') {
        const msg = addMsg('System', 0, `[ADMIN] ${parts.slice(1).join(' ')}`, true, true);
        return res.json({ ok: true, msg });
    }

    return res.status(400).json({ ok: false, error: 'Comando desconhecido' });
}

// PING (aceita user/uid e username/userId)
app.post('/ping', (req, res) => {
    const body = req.body || {};
    const user = body.user || body.username;
    const uid = String(body.uid || body.userId || user || '');
    if (!user) return res.status(400).json({ ok: false });

    trackUser(user, uid);
    cleanupMutes();

    if (BANS.has(uid)) {
        return res.status(403).json({ ok: false, banned: true, error: 'Banido' });
    }

    if (VIEWERS.size > 0) {
        for (const [k] of USERS) REPORTERS.add(k);
    }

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

// MONITOR individual (admin only - Ver Tudo)
app.post('/monitor', (req, res) => {
    const body = req.body || {};
    if (!isAdminReq(req) && !isAdminName(body.admin)) {
        return res.status(403).json({ ok: false, error: 'Sem permissão' });
    }

    const adminUid = String(body.adminUid || ADMIN);
    const targetUid = body.targetUid ? String(body.targetUid) : null;
    const active = !!body.active;

    if (!MONITOR.has(adminUid)) MONITOR.set(adminUid, new Set());
    const set = MONITOR.get(adminUid);

    if (active && targetUid) {
        set.add(targetUid);
    } else if (targetUid) {
        set.delete(targetUid);
    } else if (!active) {
        set.clear();
    }

    recomputeReporters();
    res.json({ ok: true, active });
});

// MONITOR ALL (admin only - Ver Todos toggle)
app.post('/monitor-all', (req, res) => {
    const body = req.body || {};
    if (!isAdminReq(req) && !isAdminName(body.admin)) {
        return res.status(403).json({ ok: false, error: 'Sem permissão' });
    }

    const adminUid = String(body.adminUid || ADMIN);
    const active = !!body.active;

    if (active) VIEWERS.add(adminUid);
    else VIEWERS.delete(adminUid);

    recomputeReporters();
    res.json({ ok: true, active });
});

// REPORT (client state - armazenado sem poluir /get)
app.post('/report', (req, res) => {
    const body = req.body || {};
    const data = body.data;
    if (!data) return res.status(400).json({ ok: false });

    cleanupReports();
    REPORTS.push({
        ts: Date.now(),
        type: body.reportType || 'all',
        uid: String(data.uid || ''),
        user: String(data.user || ''),
        data
    });

    res.json({ ok: true });
});

// ADMIN STATE
app.get('/admin/state', (req, res) => {
    if (!isAdminReq(req)) return res.status(403).json({ ok: false, error: 'Sem permissão' });

    cleanupMutes();
    const now = Date.now();
    const users = [];
    for (const [uid, u] of USERS) {
        const mute = MUTES.get(uid);
        users.push({
            username: u.username,
            userId: uid,
            online: now - u.lastSeen < ONLINE_TTL,
            banned: BANS.has(uid),
            muted: !!(mute && mute.until > now)
        });
    }

    const mutes = [];
    for (const [, m] of MUTES) {
        if (m.until > now) {
            mutes.push({
                username: m.username,
                userId: m.userId,
                minutesLeft: Math.max(1, Math.ceil((m.until - now) / 60000))
            });
        }
    }

    const bans = [];
    for (const [, b] of BANS) {
        bans.push({ username: b.username, userId: b.userId });
    }

    res.json({
        ok: true,
        users,
        bans,
        mutes,
        messages: MSGS.slice(-50),
        events: EVTS.slice(-50),
        online: onlineCount(),
        monitoring: [...MONITOR.entries()].map(([k, v]) => ({ admin: k, targets: [...v] })),
        viewers: [...VIEWERS],
        clearEpoch: clearEp,
        serverStartTime: startTime
    });
});

// START
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🌐 INK Global Chat na porta ${PORT}`);
    console.log(`👑 Admin: ${ADMIN}`);
    console.log(`🔑 Key: ${KEY}`);
});
