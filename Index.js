
const express = require("express");

const app = express();

app.use(express.json({ limit: "16kb" }));

const PORT = process.env.PORT || 10000;
const SERVER_START = Date.now();

const messages = [];
const players = new Map();
const cooldowns = new Map();

const MAX_MESSAGES = 200;
const MESSAGE_COOLDOWN = 2000;
const PLAYER_TIMEOUT = 45000;

function cleanPlayers() {
    const now = Date.now();

    for (const [id, player] of players) {
        if (now - player.lastPing > PLAYER_TIMEOUT) {
            players.delete(id);
        }
    }
}

app.get("/", (req, res) => {
    res.json({
        name: "ink Global Chat",
        status: "online",
        version: "1.0.0"
    });
});

// PING: registra jogadores ativos
app.post("/ping", (req, res) => {
    const { username, userId } = req.body || {};

    if (!username || !userId) {
        return res.status(400).json({
            error: "Missing player information"
        });
    }

    const id = String(userId);

    players.set(id, {
        username: String(username).slice(0, 30),
        userId: id,
        lastPing: Date.now()
    });

    cleanPlayers();

    res.json({
        success: true
    });
});

// GET: entrega mensagens e jogadores ativos
app.get("/get", (req, res) => {
    cleanPlayers();

    res.json({
        activeCount: players.size,
        serverStartTime: SERVER_START,
        bannedList: {},
        messages: messages
    });
});

// SEND: recebe mensagens
app.post("/send", (req, res) => {
    const { sender, senderId, message, isCommand } =
        req.body || {};

    if (!sender || !senderId || typeof message !== "string") {
        return res.status(400).json({
            error: "Invalid message"
        });
    }

    const text = message.trim();

    if (!text || text.length > 500) {
        return res.status(400).json({
            error: "Message must contain 1 to 500 characters"
        });
    }

    // Comandos administrativos ficam desativados
    // até existir autenticação segura no servidor.
    if (isCommand === true) {
        return res.status(403).json({
            error: "Administrative commands are disabled"
        });
    }

    const id = String(senderId);
    const now = Date.now();
    const previous = cooldowns.get(id) || 0;

    if (now - previous < MESSAGE_COOLDOWN) {
        return res.status(429).json({
            error: "Please wait before sending another message"
        });
    }

    cooldowns.set(id, now);

    const newMessage = {
        id: messages.length > 0
            ? messages[messages.length - 1].id + 1
            : 1,
        sender: String(sender).slice(0, 30),
        senderId: id,
        message: text,
        isCommand: false,
        timestamp: now
    };

    messages.push(newMessage);

    while (messages.length > MAX_MESSAGES) {
        messages.shift();
    }

    res.json({
        success: true,
        messageId: newMessage.id
    });
});

// Moderação ainda não habilitada.
app.post("/ban", (req, res) => {
    res.status(403).json({
        error: "Moderation is not configured"
    });
});

app.post("/unban", (req, res) => {
    res.status(403).json({
        error: "Moderation is not configured"
    });
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(
        "ink Global Chat running on port " + PORT
    );
});
