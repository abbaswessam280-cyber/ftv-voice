const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const SERVER_SECRET = process.env.SERVER_SECRET || "FTV_VOICE_SECRET_2026";
const PROXIMITY_RANGE = Number(process.env.PROXIMITY_RANGE) || 24;

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.use(express.static(__dirname));

app.get("/", (_req, res) => {
  const publicIndex = path.join(__dirname, "public", "index.html");
  const rootIndex = path.join(__dirname, "index.html");
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res
    .status(404)
    .send("ملف index.html غير موجود في المستودع. يرجى رفعه داخل مجلد public أو في المجلد الرئيسي.");
});

const server = http.createServer(app);

// Socket.IO لمتصفحات اللاعبين (destroyUpgrade: false حتى لا يتعارض مع WebSocket ماينكرافت)
const io = new Server(server, {
  cors: { origin: "*" },
  destroyUpgrade: false
});

// WebSocket خاص بربط العوالم العادية عبر /wsserver wss://YOUR-DOMAIN أو /mc
const mcWss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const urlPath = (req.url || "").split("?")[0];
  if (urlPath.startsWith("/socket.io")) return;
  if (urlPath === "/" || urlPath === "/mc" || urlPath === "/mc/") {
    mcWss.handleUpgrade(req, socket, head, (ws) => {
      mcWss.emit("connection", ws, req);
    });
  } else {
    socket.destroy();
  }
});

// ==========================================================
// الحالة المركزية للعبة (تتحدث من WebSocket أو من BDS HTTP تلقائياً)
// ==========================================================
let mcState = {
  mode: "none", // "ws" | "http" | "none"
  lastSync: 0,
  proximityRange: PROXIMITY_RANGE,
  players: new Map(), // playerName -> playerObj
  rooms: {}
};

const socketToPlayer = new Map(); // socketId -> playerName
const playerToSocket = new Map(); // playerName -> socketId
let pendingHttpWebActions = [];

// حالة جسر WebSocket الخاص بالعوالم العادية
let activeMcWs = null;
let lastSentConnectedSig = "";

function dimIndexToId(idx) {
  if (idx === 1) return "minecraft:nether";
  if (idx === 2) return "minecraft:the_end";
  return "minecraft:overworld";
}

function sendMcCommand(ws, commandLine, reqId = null) {
  if (!ws || ws.readyState !== 1) return null;
  const requestId = reqId || crypto.randomUUID();
  const payload = {
    header: {
      version: 1,
      requestId,
      messagePurpose: "commandRequest",
      messageType: "commandRequest"
    },
    body: {
      version: 1,
      commandLine,
      origin: { type: "player" }
    }
  };
  try {
    ws.send(JSON.stringify(payload));
  } catch (_) {}
  return requestId;
}

function pushConnectedListToWs(force = false) {
  if (!activeMcWs || activeMcWs.readyState !== 1) return;
  const names = Array.from(playerToSocket.keys()).sort();
  const sig = names.join("|");
  if (!force && sig === lastSentConnectedSig) return;
  lastSentConnectedSig = sig;
  sendMcCommand(activeMcWs, `scriptevent ftv:ws C|${sig}`);
}

// استخراج بيانات اللاعبين والرومات من ناتج tag @a list بأي لغة للعبة (عربي/إنجليزي)
function parseTagsFromStatusMessage(msg) {
  const text = String(msg || "");
  const newPlayers = new Map();
  const newRooms = {};
  const peerPrefs = [];

  const regex = /\[\[([SRP])\|([^\]]+)\]\]/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const kind = match[1];
    const parts = match[2].split("|");

    if (kind === "S" && parts.length >= 10) {
      const name = parts[0];
      newPlayers.set(name, {
        name,
        pairCode: parts[1],
        muted: parts[2] === "1",
        deafened: parts[3] === "1",
        masterVolume: Number.isFinite(Number(parts[4])) ? Number(parts[4]) : 100,
        roomId: parts[5] || "PROX",
        x: Number.isFinite(Number(parts[6])) ? Number(parts[6]) : 0,
        y: Number.isFinite(Number(parts[7])) ? Number(parts[7]) : 0,
        z: Number.isFinite(Number(parts[8])) ? Number(parts[8]) : 0,
        dimension: dimIndexToId(Number.isFinite(Number(parts[9])) ? Number(parts[9]) : 0),
        playerSettings: {}
      });
    } else if (kind === "R" && parts.length >= 4) {
      const id = parts[0];
      newRooms[id] = {
        id,
        code: parts[1],
        isPublic: parts[2] === "1",
        name: parts[3]
      };
    } else if (kind === "P" && parts.length >= 4) {
      peerPrefs.push({
        owner: parts[0],
        target: parts[1],
        muted: parts[2] === "1",
        volume: Number(parts[3])
      });
    }
  }

  for (const pref of peerPrefs) {
    const ownerObj = newPlayers.get(pref.owner);
    if (ownerObj) {
      ownerObj.playerSettings[pref.target] = {
        muted: pref.muted,
        volume: Number.isFinite(pref.volume) ? pref.volume : 100
      };
    }
  }

  return { newPlayers, newRooms };
}

mcWss.on("connection", (ws) => {
  if (activeMcWs && activeMcWs !== ws) {
    try { activeMcWs.close(); } catch (_) {}
  }
  activeMcWs = ws;
  mcState.mode = "ws";
  mcState.lastSync = Date.now();
  lastSentConnectedSig = "";

  let pendingTagReqId = null;

  sendMcCommand(ws, 'tellraw @a {"rawtext":[{"text":"§a[المايك] §fتم ربط العالم بصفحة المايك بنجاح! اضغط على جهاز المايك أو اكتب §e!مايك"}]}');
  sendMcCommand(ws, "scriptevent ftv:ws H|1");
  pushConnectedListToWs(true);

  const pollTimer = setInterval(() => {
    if (ws.readyState !== 1) return;
    pendingTagReqId = sendMcCommand(ws, "tag @a list");
  }, 450);

  const heartbeatTimer = setInterval(() => {
    if (ws.readyState !== 1) return;
    sendMcCommand(ws, "scriptevent ftv:ws H|1");
  }, 3000);

  ws.on("message", (raw) => {
    try {
      const data = JSON.parse(raw.toString());
      if (data.header && data.header.messagePurpose === "commandResponse") {
        if (data.header.requestId === pendingTagReqId) {
          mcState.lastSync = Date.now();
          mcState.mode = "ws";
          const statusMsg = (data.body && (data.body.statusMessage || data.body.details)) || "";
          const { newPlayers, newRooms } = parseTagsFromStatusMessage(statusMsg);
          mcState.players = newPlayers;
          mcState.rooms = newRooms;
          broadcastVoiceUpdates();
        }
      }
    } catch (_) {}
  });

  ws.on("close", () => {
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    if (activeMcWs === ws) {
      activeMcWs = null;
      if (mcState.mode === "ws") {
        mcState.mode = "none";
        mcState.players = new Map();
        broadcastVoiceUpdates();
      }
    }
  });
});

// ==========================================================
// حساب الصوت المكاني + الرومات + الكتم والتقليل المتبادل
// ==========================================================
function computeAudioParams(listener, speaker, proximityRange) {
  if (!listener || !speaker || listener.name === speaker.name) {
    return { gain: 0, distance: null, blocked: true };
  }

  if (speaker.muted || listener.deafened) {
    return { gain: 0, distance: null, blocked: true };
  }

  if (listener.roomId !== speaker.roomId) {
    return { gain: 0, distance: null, blocked: true };
  }

  let baseGain = 1.0;
  let dist = null;

  if (listener.roomId === "PROX" || listener.roomId === "PROXIMITY") {
    if (listener.dimension !== speaker.dimension) {
      return { gain: 0, distance: null, blocked: true };
    }
    const dx = listener.x - speaker.x;
    const dy = listener.y - speaker.y;
    const dz = listener.z - speaker.z;
    dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist >= proximityRange) {
      return { gain: 0, distance: Math.round(dist), blocked: false };
    }
    const nearDist = 4;
    if (dist > nearDist) {
      baseGain = Math.max(0, 1 - (dist - nearDist) / (proximityRange - nearDist));
      baseGain = baseGain * baseGain;
    }
  }

  const listenerPref = (listener.playerSettings && listener.playerSettings[speaker.name]) || { muted: false, volume: 100 };
  const speakerPref = (speaker.playerSettings && speaker.playerSettings[listener.name]) || { muted: false, volume: 100 };

  if (listenerPref.muted || speakerPref.muted || listenerPref.volume <= 0 || speakerPref.volume <= 0) {
    return { gain: 0, distance: dist !== null ? Math.round(dist) : null, blocked: true };
  }

  const mutualScale = speakerPref.volume < 100 ? (speakerPref.volume / 100) : 1.0;
  const masterScale = (listener.masterVolume ?? 100) / 100;
  const targetScale = (listenerPref.volume ?? 100) / 100;

  const finalGain = Math.min(2.5, Math.max(0, baseGain * masterScale * targetScale * mutualScale));
  return {
    gain: Number(finalGain.toFixed(3)),
    distance: dist !== null ? Math.round(dist) : null,
    blocked: false
  };
}

function broadcastVoiceUpdates() {
  for (const [playerName, socketId] of playerToSocket.entries()) {
    const me = mcState.players.get(playerName);
    const sock = io.sockets.sockets.get(socketId);
    if (!sock) continue;

    if (!me) {
      sock.emit("mc_offline");
      continue;
    }

    const peers = [];
    for (const [otherName, otherSocketId] of playerToSocket.entries()) {
      if (otherName === playerName) continue;
      const other = mcState.players.get(otherName);
      if (!other) continue;
      const audio = computeAudioParams(me, other, mcState.proximityRange);
      peers.push({
        name: otherName,
        socketId: otherSocketId,
        gain: audio.gain,
        distance: audio.distance,
        muted: other.muted,
        deafened: other.deafened,
        sameRoom: me.roomId === other.roomId
      });
    }

    const isProx = me.roomId === "PROX" || me.roomId === "PROXIMITY";
    const roomInfo = isProx
      ? { id: "PROX", name: "الصوت القريب العام", code: null, isPublic: true }
      : (mcState.rooms[me.roomId] || { id: me.roomId, name: "روم صوتي", code: "", isPublic: false });

    sock.emit("voice_state", {
      me: {
        name: me.name,
        muted: me.muted,
        deafened: me.deafened,
        masterVolume: me.masterVolume,
        room: roomInfo
      },
      peers
    });
  }
}

// ==========================================================
// نقطة استقبال السيرفرات المخصصة (BDS HTTP)
// ==========================================================
app.post("/api/sync", (req, res) => {
  const secret = req.headers["x-server-secret"];
  if (secret !== SERVER_SECRET) {
    return res.status(403).json({ error: "Invalid server secret" });
  }

  const body = req.body || {};
  mcState.mode = "http";
  mcState.lastSync = Date.now();
  mcState.proximityRange = Number(body.proximityRange) || PROXIMITY_RANGE;
  mcState.rooms = body.rooms || {};

  const newMap = new Map();
  for (const p of (body.players || [])) {
    newMap.set(p.name, p);
  }
  mcState.players = newMap;

  broadcastVoiceUpdates();

  const actionsToSend = pendingHttpWebActions;
  pendingHttpWebActions = [];

  return res.json({
    ok: true,
    connectedPlayers: Array.from(playerToSocket.keys()),
    webActions: actionsToSend
  });
});

app.get("/api/status", (_req, res) => {
  const mcConnected = (Date.now() - mcState.lastSync) < 6000;
  res.json({
    mcConnected,
    mode: mcConnected ? mcState.mode : "none",
    onlineInGame: mcConnected ? mcState.players.size : 0,
    onlineInVoice: playerToSocket.size
  });
});

// ==========================================================
// اتصال متصفحات اللاعبين (WebRTC Signaling)
// ==========================================================
io.on("connection", (socket) => {
  socket.on("pair", ({ code }) => {
    const cleanCode = String(code || "").trim();
    let matchedPlayer = null;

    for (const p of mcState.players.values()) {
      if (String(p.pairCode) === cleanCode) {
        matchedPlayer = p;
        break;
      }
    }

    if (!matchedPlayer) {
      socket.emit("pair_error", "الرمز غير صحيح، أو أن العالم/السيرفر غير مربوط بالموقع حالياً.");
      return;
    }

    const oldSocketId = playerToSocket.get(matchedPlayer.name);
    if (oldSocketId && oldSocketId !== socket.id) {
      const oldSock = io.sockets.sockets.get(oldSocketId);
      if (oldSock) oldSock.disconnect(true);
    }

    socketToPlayer.set(socket.id, matchedPlayer.name);
    playerToSocket.set(matchedPlayer.name, socket.id);

    const existingPeers = [];
    for (const [otherName, otherSocketId] of playerToSocket.entries()) {
      if (otherSocketId !== socket.id) {
        existingPeers.push({ name: otherName, socketId: otherSocketId });
      }
    }

    socket.emit("paired", {
      name: matchedPlayer.name,
      existingPeers
    });

    socket.broadcast.emit("peer_joined", {
      name: matchedPlayer.name,
      socketId: socket.id
    });

    pushConnectedListToWs(true);
    broadcastVoiceUpdates();
  });

  socket.on("rtc_offer", ({ to, offer }) => {
    io.to(to).emit("rtc_offer", { from: socket.id, offer });
  });

  socket.on("rtc_answer", ({ to, answer }) => {
    io.to(to).emit("rtc_answer", { from: socket.id, answer });
  });

  socket.on("rtc_ice", ({ to, candidate }) => {
    io.to(to).emit("rtc_ice", { from: socket.id, candidate });
  });

  socket.on("web_action", ({ type, value }) => {
    const name = socketToPlayer.get(socket.id);
    if (!name) return;
    const p = mcState.players.get(name);
    if (p) {
      if (type === "toggleMute") p.muted = Boolean(value);
      if (type === "toggleDeafen") p.deafened = Boolean(value);
    }

    if (mcState.mode === "ws" && activeMcWs && activeMcWs.readyState === 1) {
      const code = type === "toggleMute" ? "M" : "D";
      sendMcCommand(activeMcWs, `scriptevent ftv:ws ${code}|${name}|${value ? 1 : 0}`);
    } else {
      pendingHttpWebActions.push({ name, type, value });
    }
    broadcastVoiceUpdates();
  });

  socket.on("disconnect", () => {
    const name = socketToPlayer.get(socket.id);
    if (name) {
      socketToPlayer.delete(socket.id);
      if (playerToSocket.get(name) === socket.id) {
        playerToSocket.delete(name);
      }
      socket.broadcast.emit("peer_left", { socketId: socket.id, name });
      pushConnectedListToWs(true);
      broadcastVoiceUpdates();
    }
  });
});

server.listen(PORT, () => {
  console.log(`FTV Voice Chat Server V2 running on port ${PORT}`);
});
