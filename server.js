const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

const path = require("path");

app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 40;
const rooms = new Map();
const avatars = ["🐱","🐶","🐰","🐻","🦊","🐼","🐸","🐧","🐵","🦁","🐯","🐨"];
const colors = ["#ff6b6b","#4dabf7","#51cf66","#ffd43b","#cc5de8","#20c997","#ff922b","#f06595"];

function code6() {
  let c; do { c = String(crypto.randomInt(0, 1000000)).padStart(6, "0"); } while (rooms.has(c));
  return c;
}
function publicRoom(room) {
  return { code: room.code, phase: room.phase, players: [...room.players.values()].map(p => ({
    id:p.id, name:p.name, avatar:p.avatar, color:p.color, x:p.x, y:p.y, alive:p.alive,
    ready:p.ready, isHost:p.id===room.hostId
  })) };
}
function emitRoom(room) { io.to(room.code).emit("room:update", publicRoom(room)); }
function emitState(room) {
  io.to(room.code).emit("game:state", {
    phase:room.phase, timeLeft:room.timeLeft, players:[...room.players.values()].map(p=>({
      id:p.id,name:p.name,avatar:p.avatar,color:p.color,x:p.x,y:p.y,alive:p.alive,ready:p.ready
    })),
    hazards:room.hazards, wind:room.wind, extraction:room.extraction, round:room.round
  });
}
function stopTimers(room) {
  if (room.timer) clearInterval(room.timer);
  if (room.hazardTimer) clearInterval(room.hazardTimer);
  room.timer = null; room.hazardTimer = null;
}
function resetPlayers(room) {
  for (const p of room.players.values()) {
    p.x = 0.5 + (Math.random()-.5)*.12; p.y = 0.5 + (Math.random()-.5)*.12;
    p.alive = true; p.ready = false; p.spectating = false;
  }
}
function startRound(room) {
  if (room.players.size < 1) return;
  stopTimers(room);
  room.round += 1; room.phase = "choose"; room.timeLeft = 15;
  room.hazards = []; room.extraction = [];
  room.wind = Math.random() < .5 ? "↗" : "↙";
  resetPlayers(room);
  emitState(room); emitRoom(room);
  room.timer = setInterval(() => {
    room.timeLeft--;
    if (room.timeLeft <= 0) {
      if (room.phase === "choose") beginRun(room);
      else if (room.phase === "run") {
        room.phase = "results"; room.timeLeft = 0;
        const survivors = [...room.players.values()].filter(p=>p.alive);
        io.to(room.code).emit("game:results", { survivors:survivors.map(p=>({name:p.name,avatar:p.avatar,color:p.color})), total:room.players.size, round:room.round });
        emitState(room); clearInterval(room.timer); room.timer=null;
      }
    }
    emitState(room);
  }, 1000);
}
function beginRun(room) {
  room.phase = "run"; room.timeLeft = 30; room.hazards = [];
  emitState(room);
  room.hazardTimer = setInterval(() => {
    if (room.phase !== "run") return;
    const kind = ["rock","gas","lava"][Math.floor(Math.random()*3)];
    if (kind === "rock") {
      room.hazards.push({id:crypto.randomUUID(),kind,x:.12+Math.random()*.76,y:.12+Math.random()*.76,r:.055,warning:2,life:4});
    } else if (kind === "gas") {
      room.hazards.push({id:crypto.randomUUID(),kind,x:.1+Math.random()*.8,y:.1+Math.random()*.8,r:.12,warning:0,life:7,dx:room.wind==="↗"?.012:-.012,dy:-.008});
    } else {
      room.hazards.push({id:crypto.randomUUID(),kind,x:.5,y:.5,r:.12,warning:0,life:12});
    }
    room.hazards = room.hazards.filter(h=>h.life>0);
    for (const h of room.hazards) {
      h.life--;
      if (h.kind==="gas") { h.x+=h.dx; h.y+=h.dy; }
      if (h.kind==="rock" && h.warning===0) {
        for (const p of room.players.values()) if (p.alive && Math.hypot(p.x-h.x,p.y-h.y)<h.r*.72) p.alive=false;
      }
      if (h.kind==="gas") {
        for (const p of room.players.values()) if (p.alive && Math.hypot(p.x-h.x,p.y-h.y)<h.r*.7) p.alive=false;
      }
      if (h.kind==="lava") {
        for (const p of room.players.values()) if (p.alive && Math.hypot(p.x-.5,p.y-.5)<h.r) p.alive=false;
        h.r=Math.min(.43,h.r+.008);
      }
      if (h.warning>0) h.warning--;
    }
    if (room.timeLeft<=8 && room.extraction.length===0) {
      room.extraction = [{x:.12,y:.14,r:.075,label:"🚁"},{x:.88,y:.86,r:.075,label:"🚤"},{x:.88,y:.15,r:.075,label:"🚁"}];
      io.to(room.code).emit("game:notice","จุดรับตัวเปิดแล้ว! รีบไปยังวงกู้ภัย");
    }
    for (const p of room.players.values()) {
      if (p.alive && room.extraction.some(e=>Math.hypot(p.x-e.x,p.y-e.y)<e.r)) p.extracted=true;
    }
    // Extraction counts as survival; avoid later hazards affecting rescued players.
    for (const p of room.players.values()) if (p.extracted) p.alive=true;
    emitState(room);
  }, 1000);
}
function leaveRoom(socket) {
  const code=socket.data.room; if(!code) return;
  const room=rooms.get(code); if(!room) return;
  room.players.delete(socket.id); socket.leave(code); socket.data.room=null;
  if(room.players.size===0){stopTimers(room);rooms.delete(code);return;}
  if(room.hostId===socket.id) room.hostId=room.players.keys().next().value;
  emitRoom(room); emitState(room);
}
io.on("connection", socket => {
  socket.on("room:create", ({name,avatar}) => {
    leaveRoom(socket);
    const code=code6(), room={code,hostId:socket.id,players:new Map(),phase:"lobby",timeLeft:0,hazards:[],extraction:[],wind:"↗",round:0};
    rooms.set(code,room); addPlayer(socket,room,name,avatar); socket.emit("room:created",{code}); emitRoom(room);
  });
  socket.on("room:join", ({code,name,avatar}) => {
    leaveRoom(socket);
    const room=rooms.get(String(code||"").trim());
    if(!room) return socket.emit("error:message","ไม่พบห้องนี้ ตรวจสอบรหัสอีกครั้ง");
    if(room.players.size>=MAX_PLAYERS) return socket.emit("error:message","ห้องเต็มแล้ว (40/40)");
    if(room.phase!=="lobby" && room.phase!=="results") return socket.emit("error:message","เกมกำลังดำเนินอยู่ กรุณารอรอบใหม่");
    addPlayer(socket,room,name,avatar); socket.emit("room:joined",{code:room.code}); emitRoom(room);
  });
  function addPlayer(s,room,name,avatar) {
    const count=room.players.size;
    room.players.set(s.id,{id:s.id,name:String(name||"ผู้เล่น").slice(0,16),avatar:avatars.includes(avatar)?avatar:avatars[count%avatars.length],color:colors[count%colors.length],x:.5,y:.5,alive:true,ready:false,extracted:false});
    s.join(room.code); s.data.room=room.code;
  }
  socket.on("game:start",()=>{
    const room=rooms.get(socket.data.room); if(!room||room.hostId!==socket.id) return;
    if(room.phase==="lobby"||room.phase==="results") startRound(room);
  });
  socket.on("player:choose",({x,y})=>{
    const room=rooms.get(socket.data.room),p=room?.players.get(socket.id);
    if(!p||room.phase!=="choose")return;
    p.x=clamp(x);p.y=clamp(y);p.ready=true;emitState(room);
  });
  socket.on("player:move",({x,y})=>{
    const room=rooms.get(socket.data.room),p=room?.players.get(socket.id);
    if(!p||room.phase!=="run"||!p.alive||p.extracted)return;
    p.x=clamp(x);p.y=clamp(y);emitState(room);
  });
  socket.on("spectator:cheer",emoji=>{
    const room=rooms.get(socket.data.room);if(room)io.to(room.code).emit("spectator:cheer",{id:socket.id,emoji:String(emoji).slice(0,4)});
  });
  socket.on("disconnect",()=>leaveRoom(socket));
});
function clamp(v){return Math.max(.035,Math.min(.965,Number(v)||.5));}
server.listen(PORT,()=>console.log(`Volcano Survival running on ${PORT}`));
