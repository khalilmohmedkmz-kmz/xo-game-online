const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const fs = require("fs");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const SCORE_FILE = path.join(__dirname, "scores.json");
const TURN_SECONDS = 15;

const WIN_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

function loadAllScores() {
  try {
    if (fs.existsSync(SCORE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SCORE_FILE, "utf8"));
      if (raw && typeof raw === "object") {
        if ("X" in raw && "O" in raw && "D" in raw && typeof raw.X === "number") {
          return {
            LOBBY: {
              X: Number(raw.X) || 0,
              O: Number(raw.O) || 0,
              D: Number(raw.D) || 0,
            },
          };
        }
        return raw;
      }
    }
  } catch (e) {}
  return {};
}

let allScores = loadAllScores();

function getRoomScore(roomId) {
  if (!allScores[roomId]) {
    allScores[roomId] = { X: 0, O: 0, D: 0 };
  }
  return allScores[roomId];
}

function saveAllScores() {
  fs.writeFileSync(SCORE_FILE, JSON.stringify(allScores, null, 2), "utf8");
}

function checkWinner(board) {
  for (const [a, b, c] of WIN_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a], line: [a, b, c] };
    }
  }
  if (board.every(Boolean)) return { draw: true };
  return null;
}

function minimax(board, depth, isMaximizing, aiMark, humanMark) {
  const res = checkWinner(board);
  if (res) {
    if (res.winner === aiMark) return 10 - depth;
    if (res.winner === humanMark) return depth - 10;
    return 0;
  }

  const available = [];
  for (let i = 0; i < 9; i++) {
    if (!board[i]) available.push(i);
  }

  if (isMaximizing) {
    let best = -Infinity;
    for (const idx of available) {
      board[idx] = aiMark;
      const score = minimax(board, depth + 1, false, aiMark, humanMark);
      board[idx] = null;
      best = Math.max(best, score);
    }
    return best;
  } else {
    let best = Infinity;
    for (const idx of available) {
      board[idx] = humanMark;
      const score = minimax(board, depth + 1, true, aiMark, humanMark);
      board[idx] = null;
      best = Math.min(best, score);
    }
    return best;
  }
}

function chooseBotMove(board, difficulty, botMark) {
  const available = [];
  for (let i = 0; i < 9; i++) {
    if (!board[i]) available.push(i);
  }
  if (available.length === 0) return null;

  if (difficulty === "easy") {
    return available[Math.floor(Math.random() * available.length)];
  }

  const humanMark = botMark === "X" ? "O" : "X";
  let bestScore = -Infinity;
  let bestMoves = [];

  for (const idx of available) {
    board[idx] = botMark;
    const score = minimax([...board], 0, false, botMark, humanMark);
    board[idx] = null;
    if (score > bestScore) {
      bestScore = score;
      bestMoves = [idx];
    } else if (score === bestScore) {
      bestMoves.push(idx);
    }
  }

  return bestMoves[Math.floor(Math.random() * bestMoves.length)];
}

const rooms = new Map();

function createRoom(roomId, mode = "pvp", botDifficulty = "smart") {
  return {
    id: roomId,
    mode,
    botDifficulty,
    board: Array(9).fill(null),
    turn: "X",
    locked: false,
    players: {
      X: null,
      O: null,
    },
    timeLeft: TURN_SECONDS,
    timerId: null,
  };
}

function getOrCreateRoom(roomId, mode = "pvp", botDifficulty = "smart") {
  const cleanId = (roomId || "ROOM1").trim().toUpperCase().slice(0, 12) || "ROOM1";
  if (!rooms.has(cleanId)) {
    rooms.set(cleanId, createRoom(cleanId, mode, botDifficulty));
  }
  return rooms.get(cleanId);
}

function getPlayersInfo(room) {
  return {
    X: room.players.X ? room.players.X.name : room.mode === "ai" ? "Bot (X)" : "Waiting...",
    O: room.players.O ? room.players.O.name : room.mode === "ai" ? `Bot (${room.botDifficulty})` : "Waiting...",
  };
}

function stopRoomTimer(room) {
  if (room.timerId) {
    clearInterval(room.timerId);
    room.timerId = null;
  }
}

function startRoomTimer(room) {
  stopRoomTimer(room);
  room.timeLeft = TURN_SECONDS;
  io.to(room.id).emit("timer_tick", { timeLeft: room.timeLeft, turn: room.turn });

  if (room.locked) return;

  room.timerId = setInterval(() => {
    if (room.locked) {
      stopRoomTimer(room);
      return;
    }

    room.timeLeft -= 1;
    if (room.timeLeft <= 0) {
      room.turn = room.turn === "X" ? "O" : "X";
      room.timeLeft = TURN_SECONDS;
      io.to(room.id).emit("turn_timeout", {
        turn: room.turn,
        timeLeft: room.timeLeft,
      });
      scheduleBotTurnIfNeeded(room);
    } else {
      io.to(room.id).emit("timer_tick", {
        timeLeft: room.timeLeft,
        turn: room.turn,
      });
    }
  }, 1000);
}

function applyMove(room, idx) {
  if (typeof idx !== "number" || idx < 0 || idx > 8) return;
  if (room.locked || room.board[idx]) return;

  const mark = room.turn;
  room.board[idx] = mark;
  const scores = getRoomScore(room.id);
  const result = checkWinner(room.board);

  if (result) {
    room.locked = true;
    stopRoomTimer(room);
    if (result.winner) scores[result.winner]++;
    else if (result.draw) scores.D++;
    saveAllScores();

    io.to(room.id).emit("move_made", {
      idx,
      mark,
      board: room.board,
      result,
      scores,
      timeLeft: 0,
    });
    return;
  }

  room.turn = room.turn === "X" ? "O" : "X";
  io.to(room.id).emit("move_made", {
    idx,
    mark,
    board: room.board,
    turn: room.turn,
    scores,
  });

  startRoomTimer(room);
  scheduleBotTurnIfNeeded(room);
}

function scheduleBotTurnIfNeeded(room) {
  if (room.mode !== "ai" || room.locked) return;
  const botMark = !room.players.X ? "X" : !room.players.O ? "O" : null;
  if (!botMark || room.turn !== botMark) return;

  setTimeout(() => {
    if (room.mode !== "ai" || room.locked || room.turn !== botMark) return;
    const moveIdx = chooseBotMove([...room.board], room.botDifficulty, botMark);
    if (moveIdx !== null && moveIdx !== undefined) {
      applyMove(room, moveIdx);
    }
  }, 450);
}

app.use(express.static(path.join(__dirname, "public")));

io.on("connection", (socket) => {
  let currentRoom = null;
  let myRole = "SPECTATOR";

  socket.on("join_room", ({ roomCode, playerName, mode, botDifficulty }) => {
    const prevRoom = currentRoom;

    if (prevRoom) {
      socket.leave(prevRoom.id);
      if (prevRoom.players.X?.socketId === socket.id) prevRoom.players.X = null;
      if (prevRoom.players.O?.socketId === socket.id) prevRoom.players.O = null;

      const stillHasHuman = Boolean(prevRoom.players.X || prevRoom.players.O);
      if (!stillHasHuman) {
        stopRoomTimer(prevRoom);
      } else {
        io.to(prevRoom.id).emit("players_update", {
          players: getPlayersInfo(prevRoom),
        });
      }
    }

    const cleanName = (playerName || "").trim().slice(0, 18) || "Player";
    const room = getOrCreateRoom(roomCode, mode || "pvp", botDifficulty || "smart");

    const modeChanged = mode === "ai" || mode === "pvp" ? room.mode !== mode : false;
    if (mode === "ai" || mode === "pvp") {
      room.mode = mode;
    }
    if (botDifficulty === "easy" || botDifficulty === "smart") {
      room.botDifficulty = botDifficulty;
    }

    currentRoom = room;
    socket.join(room.id);

    if (room.mode === "ai" && (modeChanged || (!room.players.X && !room.players.O))) {
      room.board = Array(9).fill(null);
      room.turn = "X";
      room.locked = false;
    }

    myRole = "SPECTATOR";
    if (!room.players.X) {
      room.players.X = { socketId: socket.id, name: cleanName };
      myRole = "X";
    } else if (!room.players.O) {
      room.players.O = { socketId: socket.id, name: cleanName };
      myRole = "O";
    }

    const scores = getRoomScore(room.id);
    socket.emit("init_state", {
      roomId: room.id,
      role: myRole,
      mode: room.mode,
      botDifficulty: room.botDifficulty,
      board: room.board,
      turn: room.turn,
      locked: room.locked,
      scores,
      players: getPlayersInfo(room),
      timeLeft: room.timeLeft,
    });

    io.to(room.id).emit("players_update", {
      players: getPlayersInfo(room),
    });

    if (!room.locked) {
      startRoomTimer(room);
      scheduleBotTurnIfNeeded(room);
    }
  });

  socket.on("make_move", (idx) => {
    if (!currentRoom) return;
    if (myRole !== "X" && myRole !== "O") return;
    if (currentRoom.players[myRole]?.socketId !== socket.id) return;
    if (currentRoom.turn !== myRole) return;

    applyMove(currentRoom, idx);
  });

  socket.on("reset_board", () => {
    if (!currentRoom) return;
    currentRoom.board = Array(9).fill(null);
    currentRoom.locked = false;
    io.to(currentRoom.id).emit("board_reset", {
      board: currentRoom.board,
      turn: currentRoom.turn,
    });
    startRoomTimer(currentRoom);
    scheduleBotTurnIfNeeded(currentRoom);
  });

  socket.on("new_match", () => {
    if (!currentRoom) return;
    allScores[currentRoom.id] = { X: 0, O: 0, D: 0 };
    saveAllScores();
    currentRoom.board = Array(9).fill(null);
    currentRoom.turn = "X";
    currentRoom.locked = false;
    io.to(currentRoom.id).emit("match_reset", {
      board: currentRoom.board,
      turn: currentRoom.turn,
      scores: allScores[currentRoom.id],
    });
    startRoomTimer(currentRoom);
    scheduleBotTurnIfNeeded(currentRoom);
  });

  socket.on("chat_message", (text) => {
    if (!currentRoom) return;
    const msg = String(text || "").trim().slice(0, 140);
    if (!msg) return;
    const senderName =
      myRole === "X" || myRole === "O"
        ? currentRoom.players[myRole]?.name || myRole
        : "Spectator";

    io.to(currentRoom.id).emit("chat_message", {
      sender: senderName,
      role: myRole,
      text: msg,
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    });
  });

  socket.on("disconnect", () => {
    if (!currentRoom) return;
    if (currentRoom.players.X?.socketId === socket.id) currentRoom.players.X = null;
    if (currentRoom.players.O?.socketId === socket.id) currentRoom.players.O = null;

    io.to(currentRoom.id).emit("players_update", {
      players: getPlayersInfo(currentRoom),
    });

    const hasAnyPlayer = Boolean(currentRoom.players.X || currentRoom.players.O);
    if (!hasAnyPlayer) {
      stopRoomTimer(currentRoom);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});