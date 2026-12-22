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

function makeRoomCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

io.on("connection", (socket) => {
  console.log("ผู้เล่นเชื่อมต่อ:", socket.id);

  // 1. สร้างห้อง
  socket.on("createRoom", ({ name, hero }) => {
    let code = makeRoomCode();
    while (rooms.has(code)) code = makeRoomCode();

    const player = {
      id: socket.id,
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
    });

    socket.join(code);
    socket.data.roomCode = code;
    socket.emit("roomCreated", { code, players: Object.values(rooms.get(code).players) });
  });

  // 2. เข้าห้องด้วยรหัส
  socket.on("joinRoom", ({ code, name, hero }) => {
    const room = rooms.get(String(code).trim());
    if (!room) {
      return socket.emit("errorMsg", "ไม่พบรหัสห้องนี้");
    }

    const playerCount = Object.keys(room.players).length;
    const team = playerCount % 2 === 0 ? "blue" : "red";

    room.players[socket.id] = {
      id: socket.id,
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
      players: Object.values(room.players),
    });
  });

  // 3. เริ่มเกม
  socket.on("startGame", () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    room.started = true;
    io.to(code).emit("gameStarted", { players: Object.values(room.players) });
  });

  // 4. รับอินพุตการเดินจากผู้เล่นทุกคน (เท่าเทียมกัน ไม่มี Host/Guest)
  socket.on("input", ({ x, y }) => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.players[socket.id]) return;

    // เก็บทิศทางเดิน (-1 ถึง 1)
    room.players[socket.id].inputX = Math.max(-1, Math.min(1, Number(x) || 0));
    room.players[socket.id].inputY = Math.max(-1, Math.min(1, Number(y) || 0));
  });

  // 5. ผู้เล่นออกจากเกม / หลุด
  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;

    delete room.players[socket.id];
    if (Object.keys(room.players).length === 0) {
      rooms.delete(code);
    } else {
      io.to(code).emit("lobbyUpdate", {
        code: room.code,
        players: Object.values(room.players),
      });
    }
  });
});

// ลูปกลางของเซิร์ฟเวอร์ (Tick Rate 20 ครั้ง/วินาที = ทุก 50ms)
const SPEED = 240; // ความเร็วเดิน (px ต่อวินาที)
const TICK_MS = 50;
const DT = TICK_MS / 1000;

setInterval(() => {
  for (const [code, room] of rooms.entries()) {
    if (!room.started) continue;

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
