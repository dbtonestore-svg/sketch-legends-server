const express = require("express");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");

const app = express();
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*", // อนุญาตให้เว็บจาก Vercel เข้ามาเชื่อมได้
    methods: ["GET", "POST"],
  },
});

const rooms = new Map(); // เก็บข้อมูลห้องทั้งหมด

// ระยะผ่อนผันให้ผู้เล่นที่เน็ตหลุดกลับเข้าห้องเดิม
const REJOIN_MS = 20000;
const dropTimers = new Map(); // token -> timeout

// ส่งรายชื่อผู้เล่นโดยไม่เปิดเผย token
const publicPlayers = (room) => Object.values(room.players).map(({ token, ...p }) => p);

function removePlayer(room, id) {
  if (!room.players[id]) return;
  delete room.players[id];
  if (id === room.hostId) {
    // เกมจำลองที่เครื่อง Host ถ้า Host ออก ต้องปิดห้อง
    io.to(room.code).emit("roomClosed");
    rooms.delete(room.code);
  } else {
    io.to(room.code).emit("lobbyUpdate", { code: room.code, players: publicPlayers(room) });
  }
}

function makeRoomCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

io.on("connection", (socket) => {
  console.log("ผู้เล่นเชื่อมต่อ:", socket.id);

  // 1. สร้างห้อง
  socket.on("createRoom", ({ name, hero, key, token } = {}) => {
    let code = makeRoomCode();
    while (rooms.has(code)) code = makeRoomCode();

    const player = {
      id: socket.id,
      key,
      token,
      name: name || "Player",
      hero: hero || "samurai",
      team: "blue",
      x: 300,
      y: 300,
      hp: 1000,
      inputX: 0,
      inputY: 0,
    };

    rooms.set(code, {
      code,
      players: { [socket.id]: player },
      started: false,
      hostId: socket.id,
      state: null, // ข้อมูลล็อบบี้ล่าสุดจาก Host
    });

    socket.join(code);
    socket.data.roomCode = code;
    socket.emit("roomCreated", { code, players: publicPlayers(rooms.get(code)) });
  });

  // 2. เข้าห้องด้วยรหัส
  socket.on("joinRoom", ({ code, name, hero, key, token } = {}) => {
    const room = rooms.get(String(code).trim());
    if (!room) {
      return socket.emit("errorMsg", "ไม่พบรหัสห้องนี้");
    }

    const playerCount = Object.keys(room.players).length;
    if (room.started) return socket.emit("errorMsg", "ห้องนี้เริ่มเกมไปแล้ว");
    if (playerCount >= 10) return socket.emit("errorMsg", "ห้องเต็มแล้ว");
    const team = playerCount % 2 === 0 ? "blue" : "red";

    room.players[socket.id] = {
      id: socket.id,
      key,
      token,
      name: name || "Guest",
      hero: hero || "sniper",
      team,
      x: team === "blue" ? 300 : 1700,
      y: team === "blue" ? 300 : 1700,
      hp: 1000,
      inputX: 0,
      inputY: 0,
    };

    socket.join(room.code);
    socket.data.roomCode = room.code;

    io.to(room.code).emit("lobbyUpdate", {
      code: room.code,
      players: publicPlayers(room),
    });
    if (room.state) socket.emit("roomState", room.state);
  });

  // 3. เริ่มเกม
  socket.on("startGame", () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || room.hostId !== socket.id) return;
    room.started = true;
    io.to(code).emit("gameStarted", { players: publicPlayers(room) });
  });

  // 4. รับอินพุตการเดินจากผู้เล่นทุกคน (เท่าเทียมกัน ไม่มี Host/Guest)
  socket.on("input", (data) => {
    const { x, y, value } = data || {};
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.players[socket.id]) return;

    // เก็บทิศทางเดิน (-1 ถึง 1)
    room.players[socket.id].inputX = Math.max(-1, Math.min(1, Number(x) || 0));
    room.players[socket.id].inputY = Math.max(-1, Math.min(1, Number(y) || 0));

    // ส่งต่อให้ Host (เลือกฮีโร่/ช่องทีม และสกิล/ไอเทมระหว่างเกม)
    if (value && socket.id !== room.hostId) {
      io.to(room.hostId).emit("guestInput", { key: room.players[socket.id].key, value });
    }
  });

  // Host -> ทุกคน: ข้อมูลล็อบบี้
  socket.on("roomState", (state, ack) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    room.state = state;
    socket.to(room.code).emit("roomState", state);
    if (typeof ack === "function") ack(true);
  });

  // Host -> ทุกคน: สถานะเกม (volatile = ทิ้งเฟรมเก่าเมื่อเน็ตช้า)
  socket.on("snapshot", (snap) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    socket.to(room.code).volatile.emit("snapshot", snap);
  });

  // กลับเข้าห้องเดิมหลัง reconnect
  socket.on("resumeRoom", ({ code, token } = {}, ack) => {
    if (typeof ack !== "function") return;
    const room = rooms.get(code);
    const player = room && token && Object.values(room.players).find((p) => p.token === token);
    if (!player) return ack({ ok: false });

    clearTimeout(dropTimers.get(token));
    dropTimers.delete(token);
    const oldId = player.id;
    delete room.players[oldId];
    player.id = socket.id;
    room.players[socket.id] = player;
    if (room.hostId === oldId) room.hostId = socket.id;
    socket.join(code);
    socket.data.roomCode = code;
    ack({ ok: true });
    io.to(code).emit("lobbyUpdate", { code, players: publicPlayers(room) });
    if (room.hostId !== socket.id && room.state) socket.emit("roomState", room.state);
  });

  // ตั้งใจออกจากห้อง: ลบทันที
  socket.on("leaveRoom", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    socket.leave(room.code);
    socket.data.roomCode = undefined;
    removePlayer(room, socket.id);
  });

  // 5. ผู้เล่นออกจากเกม / หลุด
  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;

    const player = room.players[socket.id];
    if (!player) return;
    if (!player.token) return removePlayer(room, socket.id);
    // หลุดโดยไม่ตั้งใจ: รอให้ต่อกลับก่อนค่อยลบ
    dropTimers.set(player.token, setTimeout(() => {
      dropTimers.delete(player.token);
      if (rooms.get(code) === room) removePlayer(room, player.id);
    }, REJOIN_MS));
  });
});

// ลูปกลางของเซิร์ฟเวอร์ (Tick Rate 20 ครั้ง/วินาที = ทุก 50ms)
const SPEED = 240; // ความเร็วเดิน (px ต่อวินาที)
const TICK_MS = 50;
const DT = TICK_MS / 1000;

setInterval(() => {
  for (const [code, room] of rooms.entries()) {
    // ห้องที่ Host จำลองเกมเอง (ส่ง roomState) ไม่ต้องจำลองซ้ำที่เซิร์ฟเวอร์
    if (!room.started || room.state) continue;

    const list = Object.values(room.players);
    for (const p of list) {
      p.x = Math.round(p.x + p.inputX * SPEED * DT);
      p.y = Math.round(p.y + p.inputY * SPEED * DT);
    }

    // ส่งตำแหน่งกลมๆ (Math.round) ให้ทุกคนในห้องพร้อมกัน
    io.to(code).emit("state", {
      t: Date.now(),
      players: list.map((p) => ({
        id: p.id,
        x: p.x,
        y: p.y,
        hp: p.hp,
      })),
    });
  }
}, TICK_MS);

app.get("/", (req, res) => {
  res.send("Sketch Legends Server is running!");
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
