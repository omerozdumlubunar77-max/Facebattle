const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

app.use(cors());
app.use(express.static('public'));

// ===== MATCHMAKING SYSTEM =====
const waitingPlayers = [];
const activeBattles = {};
const playerRatings = {};

const K_FACTOR = 32;
const BASE_RATING = 1000;

function getRating(socketId) {
  if (!playerRatings[socketId]) {
    playerRatings[socketId] = { rating: BASE_RATING, wins: 0, losses: 0, totalBattles: 0 };
  }
  return playerRatings[socketId];
}

function calculateElo(winnerRating, loserRating) {
  const expectedWinner = 1 / (1 + Math.pow(10, (loserRating - winnerRating) / 400));
  const newWinnerRating = Math.round(winnerRating + K_FACTOR * (1 - expectedWinner));
  const newLoserRating = Math.round(loserRating + K_FACTOR * (0 - expectedWinner));
  return { newWinnerRating, newLoserRating };
}

// ===== SOCKET.IO HANDLER =====
io.on('connection', (socket) => {
  console.log('Player connected: ' + socket.id);
  
  socket.on('join-queue', (data) => {
    const player = {
      id: socket.id,
      name: data.name || 'Player_' + socket.id.slice(0, 5),
      rating: getRating(socket.id).rating,
      socket: socket
    };
    
    if (waitingPlayers.length > 0) {
      const opponent = waitingPlayers.shift();
      createBattle(player, opponent);
    } else {
      waitingPlayers.push(player);
      socket.emit('waiting', { message: 'Suche Gegner...', position: 1 });
      console.log(player.name + ' joined queue');
    }
  });
  
  // WebRTC Signaling
  socket.on('offer', (data) => {
    io.to(data.target).emit('offer', { offer: data.offer, sender: socket.id });
  });
  
  socket.on('answer', (data) => {
    io.to(data.target).emit('answer', { answer: data.answer, sender: socket.id });
  });
  
  socket.on('ice-candidate', (data) => {
    io.to(data.target).emit('ice-candidate', { candidate: data.candidate, sender: socket.id });
  });
  
  // Scan-Ergebnis
  socket.on('scan-complete', (data) => {
    const battle = findBattleByPlayer(socket.id);
    if (!battle) return;
    
    if (battle.player1.id === socket.id) {
      battle.player1Score = data.score;
      battle.player1Details = data.details;
    } else {
      battle.player2Score = data.score;
      battle.player2Details = data.details;
    }
    
    if (battle.player1Score !== undefined && battle.player2Score !== undefined) {
      endBattle(battle);
    } else {
      const opponent = battle.player1.id === socket.id ? battle.player2 : battle.player1;
      opponent.socket.emit('opponent-scanning', { message: 'Gegner scannt...' });
    }
  });
  
  // Chat
  socket.on('chat-message', (data) => {
    const battle = findBattleByPlayer(socket.id);
    if (battle) {
      const opponent = battle.player1.id === socket.id ? battle.player2 : battle.player1;
      opponent.socket.emit('chat-message', { sender: data.sender, message: data.message });
    }
  });
  
  socket.on('disconnect', () => {
    console.log('Player disconnected: ' + socket.id);
    
    const queueIndex = waitingPlayers.findIndex(p => p.id === socket.id);
    if (queueIndex !== -1) waitingPlayers.splice(queueIndex, 1);
    
    const battle = findBattleByPlayer(socket.id);
    if (battle && battle.status === 'active') {
      const opponent = battle.player1.id === socket.id ? battle.player2 : battle.player1;
      opponent.socket.emit('opponent-left', { message: 'Gegner hat das Battle verlassen. Du gewinnst!' });
      
      const oppStats = getRating(opponent.id);
      oppStats.wins++;
      oppStats.totalBattles++;
      
      delete activeBattles[battle.id];
    }
  });
});

function createBattle(player1, player2) {
  const battleId = uuidv4();
  const battle = {
    id: battleId,
    player1: player1,
    player2: player2,
    status: 'active',
    player1Score: undefined,
    player2Score: undefined,
    startTime: Date.now()
  };
  
  activeBattles[battleId] = battle;
  
  player1.socket.emit('battle-found', {
    battleId: battleId,
    opponent: { id: player2.id, name: player2.name, rating: player2.rating },
    role: 'player1'
  });
  
  player2.socket.emit('battle-found', {
    battleId: battleId,
    opponent: { id: player1.id, name: player1.name, rating: player1.rating },
    role: 'player2'
  });
  
  console.log('Battle started: ' + player1.name + ' vs ' + player2.name);
}

function findBattleByPlayer(playerId) {
  return Object.values(activeBattles).find(b => b.player1.id === playerId || b.player2.id === playerId);
}

function endBattle(battle) {
  const player1 = battle.player1;
  const player2 = battle.player2;
  const player1Score = battle.player1Score;
  const player2Score = battle.player2Score;
  
  const p1Wins = player1Score > player2Score;
  const winner = p1Wins ? player1 : player2;
  const loser = p1Wins ? player2 : player1;
  
  const winnerStats = getRating(winner.id);
  const loserStats = getRating(loser.id);
  
  const eloResult = calculateElo(winnerStats.rating, loserStats.rating);
  
  winnerStats.rating = eloResult.newWinnerRating;
  winnerStats.wins++;
  winnerStats.totalBattles++;
  
  loserStats.rating = eloResult.newLoserRating;
  loserStats.losses++;
  loserStats.totalBattles++;
  
  player1.socket.emit('battle-result', {
    winner: p1Wins,
    yourScore: player1Score,
    opponentScore: player2Score,
    yourDetails: battle.player1Details,
    opponentDetails: battle.player2Details,
    yourRating: getRating(player1.id).rating,
    ratingChange: p1Wins ? (eloResult.newWinnerRating - winnerStats.rating + K_FACTOR) : (eloResult.newLoserRating - loserStats.rating)
  });
  
  player2.socket.emit('battle-result', {
    winner: !p1Wins,
    yourScore: player2Score,
    opponentScore: player1Score,
    yourDetails: battle.player2Details,
    opponentDetails: battle.player1Details,
    yourRating: getRating(player2.id).rating,
    ratingChange: !p1Wins ? (eloResult.newWinnerRating - winnerStats.rating + K_FACTOR) : (eloResult.newLoserRating - loserStats.rating)
  });
  
  console.log('Battle ended: ' + winner.name + ' wins! (' + player1Score + ' vs ' + player2Score + ')');
  
  setTimeout(() => delete activeBattles[battle.id], 30000);
}

// Stats Endpoint
app.get('/stats', (req, res) => {
  res.json({
    onlinePlayers: io.engine.clientsCount,
    waitingPlayers: waitingPlayers.length,
    activeBattles: Object.keys(activeBattles).length,
    totalPlayers: Object.keys(playerRatings).length,
    topPlayers: Object.entries(playerRatings)
      .map(([id, stats]) => ({ id: id, ...stats }))
      .sort((a, b) => b.rating - a.rating)
      .slice(0, 10)
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('FaceBattle Server running on port ' + PORT);
  console.log('Stats: http://localhost:' + PORT + '/stats');
});