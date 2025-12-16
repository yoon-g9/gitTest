// server.js
// 실행: npm i express socket.io && node server.js
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "public"))); // public/, public/img/ 모두 서빙됨

const PORT = 3000;

/**
 * [전역 상태: 메모리 기반]
 * - nickToSid: 닉네임 중복 접속 방지 (nickname -> socketId)
 * - rooms: 게임방 (roomId -> roomObject)
 */
const nickToSid = new Map();
const rooms = new Map();

/** 유틸 */
const now = () => Date.now();
const safeNick = (n) => String(n ?? "").trim().slice(0, 16);
const safeRoomName = (n) => String(n ?? "New Room").trim().slice(0, 30);
const safeAvatar = (v) => {
  const s = String(v ?? "").trim();
  // 아주 간단한 검증: 공백 제거 + 너무 길면 컷 + 기본값
  if (!s) return "/img/ch1.png";
  return s.slice(0, 120);
};
const makeId = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** 로비(방선택)용 방 리스트 */
function listRooms() {
  return [...rooms.values()].map((r) => ({
    id: r.id,
    name: r.name,
    status: r.status, // "open"|"playing"
    playerCount: r.players.size,
    hasPassword: !!r.password,
    createdAt: r.createdAt,
  }));
}
function broadcastRooms() {
  io.emit("rooms:update", listRooms());
}

/** 랜덤 스폰(캔버스 800x500 기준) */
function randomSpawn() {
  return { x: 40 + Math.random() * 720, y: 40 + Math.random() * 420 };
}

/** 충돌(술래가 닿았는지) */
function collide(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dist2 = dx * dx + dy * dy;
  const hit = 18 * 2;
  return dist2 <= hit * hit;
}

/** room을 클라로 보내기 좋은 형태로 변환 */
function publicRoom(room) {
  return {
    id: room.id,
    name: room.name,
    status: room.status,
    hostSocketId: room.hostSocketId,
    players: [...room.players.values()].map((p) => ({
      socketId: p.socketId,
      nickname: p.nickname,
      avatar: p.avatar, // ✅ 캐릭터 이미지 경로
      x: p.x,
      y: p.y,
      frozen: p.frozen,
      role: p.role, // "runner"|"tagger"
      tagCount: p.tagCount,
    })),
    chat: room.chat.slice(-50),
    game: room.game
      ? { startedAt: room.game.startedAt, endedAt: room.game.endedAt, taggerId: room.game.taggerId }
      : null,
  };
}

/**
 * 이동 좌표가 너무 자주 브로드캐스트되면 부담이 큼.
 * 그래서 room마다 50ms(20fps) 정도로 쓰로틀 브로드캐스트.
 */
function broadcastRoomStateThrottled(room) {
  const t = now();
  if (!room._lastStateEmitAt) room._lastStateEmitAt = 0;
  if (t - room._lastStateEmitAt < 50) return; // 50ms 쓰로틀
  room._lastStateEmitAt = t;
  io.to(room.id).emit("room:state", publicRoom(room));
}

/**
 * 게임 종료 + 점수/등수 계산
 * - runner: 버틴 초 * 10
 * - tagger: (잡은 수 * 100) + (게임시간 * 2)
 */
function endGame(room) {
  if (!room || room.status !== "playing" || !room.game) return;

  room.game.endedAt = now();
  const durationSec = Math.max(1, Math.floor((room.game.endedAt - room.game.startedAt) / 1000));

  const results = [];
  for (const p of room.players.values()) {
    let score = 0;
    if (p.role === "tagger") {
      score = p.tagCount * 100 + durationSec * 2;
    } else {
      const endAt = p.taggedAt ?? room.game.endedAt;
      const survived = Math.max(0, Math.floor((endAt - p.runnerStartAt) / 1000));
      score = survived * 10;
    }
    results.push({ socketId: p.socketId, nickname: p.nickname, score });
  }
  results.sort((a, b) => b.score - a.score);
  results.forEach((r, i) => (r.rank = i + 1));

  // 방 상태 초기화(대기방으로 복귀)
  room.status = "open";
  room.game = null;
  for (const p of room.players.values()) {
    p.role = "runner";
    p.frozen = false;
    p.freezeCooldownUntil = 0;
    p.tagCount = 0;
    p.runnerStartAt = null;
    p.taggedAt = null;
  }

  io.to(room.id).emit("game:ended", { durationSec, results });
  io.to(room.id).emit("room:state", publicRoom(room));
  broadcastRooms();
}

/**
 * 태그 판정
 * - 전염식: 잡히면 그 사람도 tagger (기존 술래도 계속 술래)
 * - 얼음 상태인 상대는 태그 불가
 */
function tryTag(room) {
  if (!room?.game || room.status !== "playing") return;

  const tagger = room.players.get(room.game.taggerId);
  if (!tagger || tagger.frozen) return; // 술래가 얼음이면 잡기 불가

  for (const p of room.players.values()) {
    if (p.socketId === tagger.socketId) continue;
    if (p.role === "tagger") continue;
    if (p.frozen) continue; // ✅ 얼음 상태 상대는 태그 불가

    if (collide(tagger, p)) {
      p.taggedAt = now();
      p.role = "tagger";
      tagger.tagCount += 1;
      room.game.allTagged.add(p.socketId);

      io.to(room.id).emit("game:tag", { newTaggerId: p.socketId, by: tagger.socketId });

      if (room.game.allTagged.size >= room.players.size) endGame(room);
      else io.to(room.id).emit("room:state", publicRoom(room));
      return;
    }
  }
}

io.on("connection", (socket) => {
  socket.data.nickname = null;
  socket.data.roomId = null;
  socket.data.avatar = "/img/ch1.png"; // ✅ 기본 캐릭터

  /**
   * 1) 닉네임(+아바타) 설정
   * - 기존: 문자열 닉네임
   * - 변경: 문자열 또는 { nickname, avatar } 둘 다 허용
   */
  socket.on("auth:setNickname", (payload, cb) => {
    const nickname = typeof payload === "string" ? payload : payload?.nickname;
    const avatar = typeof payload === "string" ? socket.data.avatar : payload?.avatar;

    const nick = safeNick(nickname);
    if (!nick) return cb?.({ ok: false, reason: "EMPTY_NICK" });

    const existingSid = nickToSid.get(nick);
    if (existingSid && existingSid !== socket.id) return cb?.({ ok: false, reason: "DUPLICATE_NICK" });

    // 기존 닉네임이 있었다면 해제
    if (socket.data.nickname) {
      const mapped = nickToSid.get(socket.data.nickname);
      if (mapped === socket.id) nickToSid.delete(socket.data.nickname);
    }

    socket.data.nickname = nick;
    socket.data.avatar = safeAvatar(avatar);
    nickToSid.set(nick, socket.id);

    cb?.({ ok: true, nickname: nick, avatar: socket.data.avatar });
    socket.emit("rooms:update", listRooms());
  });

  /** 2) 방 생성 */
  socket.on("rooms:create", ({ name, password }, cb) => {
    if (!socket.data.nickname) return cb?.({ ok: false, reason: "NO_NICK" });

    const id = makeId();
    const room = {
      id,
      name: safeRoomName(name),
      password: password ? String(password) : null,
      status: "open",
      hostSocketId: socket.id,
      createdAt: now(),
      players: new Map(),
      chat: [],
      game: null,
      _lastStateEmitAt: 0, // ✅ 쓰로틀 상태
    };

    room.players.set(socket.id, {
      socketId: socket.id,
      nickname: socket.data.nickname,
      avatar: socket.data.avatar, // ✅
      x: 0,
      y: 0,
      frozen: false,
      freezeCooldownUntil: 0,
      role: "runner",
      runnerStartAt: null,
      taggedAt: null,
      tagCount: 0,
    });

    rooms.set(id, room);
    cb?.({ ok: true, roomId: id });
    broadcastRooms();
  });

  /** 2) 방 입장 */
  socket.on("rooms:join", ({ roomId, password }, cb) => {
    if (!socket.data.nickname) return cb?.({ ok: false, reason: "NO_NICK" });

    const room = rooms.get(roomId);
    if (!room) return cb?.({ ok: false, reason: "NO_ROOM" });
    if (room.status !== "open") return cb?.({ ok: false, reason: "ROOM_PLAYING" });

    if (room.password && room.password !== String(password ?? "")) {
      return cb?.({ ok: false, reason: "BAD_PASSWORD" });
    }

    socket.join(room.id);
    socket.data.roomId = room.id;

    const existing = room.players.get(socket.id);
    if (existing) {
      existing.nickname = socket.data.nickname;
      existing.avatar = socket.data.avatar; // ✅ 최신 반영
    } else {
      room.players.set(socket.id, {
        socketId: socket.id,
        nickname: socket.data.nickname,
        avatar: socket.data.avatar, // ✅
        x: 0,
        y: 0,
        frozen: false,
        freezeCooldownUntil: 0,
        role: "runner",
        runnerStartAt: null,
        taggedAt: null,
        tagCount: 0,
      });
    }

    cb?.({ ok: true, roomId: room.id });
    io.to(room.id).emit("room:state", publicRoom(room));
    broadcastRooms();
  });

  /** 2) 방 나가기 */
  socket.on("rooms:leave", (cb) => {
    const roomId = socket.data.roomId;
    const room = rooms.get(roomId);

    if (!room) {
      socket.data.roomId = null;
      return cb?.({ ok: true });
    }

    socket.leave(room.id);
    room.players.delete(socket.id);

    if (room.hostSocketId === socket.id) {
      const next = room.players.values().next().value;
      room.hostSocketId = next ? next.socketId : null;
    }

    if (room.players.size === 0) rooms.delete(room.id);
    else {
      if (room.status === "playing") endGame(room);
      else io.to(room.id).emit("room:state", publicRoom(room));
    }

    socket.data.roomId = null;
    broadcastRooms();
    cb?.({ ok: true });
  });

  /** 3) 대기방 채팅 */
  socket.on("room:chat", (msg) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;

    const text = String(msg ?? "").trim().slice(0, 200);
    if (!text) return;

    const payload = { nick: p.nickname, msg: text, ts: now() };
    room.chat.push(payload);
    io.to(room.id).emit("room:chat", payload);
  });

  /** 4) 게임 시작(방장 + 최소2명) */
  socket.on("game:start", (cb) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return cb?.({ ok: false, reason: "NO_ROOM" });
    if (room.hostSocketId !== socket.id) return cb?.({ ok: false, reason: "NOT_HOST" });
    if (room.players.size < 2) return cb?.({ ok: false, reason: "NEED_2" });
    if (room.status === "playing") return cb?.({ ok: false, reason: "ALREADY" });

    room.status = "playing";
    room.game = { startedAt: now(), endedAt: null, taggerId: null, allTagged: new Set() };
    room._lastStateEmitAt = 0;

    for (const p of room.players.values()) {
      const s = randomSpawn();
      p.x = s.x;
      p.y = s.y;
      p.frozen = false;
      p.freezeCooldownUntil = 0;
      p.tagCount = 0;
      p.taggedAt = null;
      p.runnerStartAt = now();
      p.role = "runner";
    }

    const arr = [...room.players.values()];
    const first = arr[Math.floor(Math.random() * arr.length)];
    first.role = "tagger";
    room.game.taggerId = first.socketId;
    room.game.allTagged.add(first.socketId);

    io.to(room.id).emit("game:started", { startedAt: room.game.startedAt, taggerId: room.game.taggerId });
    io.to(room.id).emit("room:state", publicRoom(room));
    broadcastRooms();
    cb?.({ ok: true });
  });

  /** 4) 이동: ✅ 이동 후 상태를 쓰로틀 브로드캐스트 */
  socket.on("game:move", ({ dx, dy }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.status !== "playing") return;
    const p = room.players.get(socket.id);
    if (!p || p.frozen) return; // 얼음이면 이동 불가

    const speed = 6;
    p.x = clamp(p.x + Number(dx || 0) * speed, 20, 780);
    p.y = clamp(p.y + Number(dy || 0) * speed, 20, 480);

    if (p.role === "tagger") tryTag(room);

    // ✅ 여기 핵심: 이동에도 클라로 좌표 갱신 전송
    broadcastRoomStateThrottled(room);
  });

  /**
   * 4) 얼음 토글(룰)
   * - 얼음 ON: 쿨타임 중이면 거절
   * - 얼음 OFF: 즉시 해제 + 해제 후 3초 쿨타임 시작
   */
  socket.on("game:toggleFreeze", () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.status !== "playing") return;
    const p = room.players.get(socket.id);
    if (!p) return;

    const t = now();

    if (!p.frozen) {
      if (t < (p.freezeCooldownUntil || 0)) {
        socket.emit("game:freezeCooldown", { remainMs: p.freezeCooldownUntil - t });
        return;
      }
      p.frozen = true;
      io.to(room.id).emit("room:state", publicRoom(room));
      return;
    }

    p.frozen = false;
    p.freezeCooldownUntil = t + 3000;
    io.to(room.id).emit("room:state", publicRoom(room));
  });

  /** 연결 해제 */
  socket.on("disconnect", () => {
    if (socket.data.nickname) {
      const mapped = nickToSid.get(socket.data.nickname);
      if (mapped === socket.id) nickToSid.delete(socket.data.nickname);
    }

    const room = rooms.get(socket.data.roomId);
    if (!room) return;

    room.players.delete(socket.id);
    if (room.hostSocketId === socket.id) {
      const next = room.players.values().next().value;
      room.hostSocketId = next ? next.socketId : null;
    }

    if (room.players.size === 0) rooms.delete(room.id);
    else {
      if (room.status === "playing") endGame(room);
      else io.to(room.id).emit("room:state", publicRoom(room));
    }
    broadcastRooms();
  });
});

server.listen(PORT, () => console.log(`http://localhost:${PORT}`));
