const socket = io();

const lobbyUI = document.getElementById('lobby-ui');
const playerListUI = document.getElementById('player-list');
const readyBtn = document.getElementById('ready-btn');
const startBtn = document.getElementById('start-game-btn');
const canvas = document.getElementById('game-canvas');
const ctx = canvas.getContext('2d');

let players = {};
let projectiles = [];
let weaponPickups = [];
let lavaY = null;
let platforms = [];
let gameState = 'lobby'; // 'lobby', 'countdown', 'playing'
let currentCountdown = 0;
let currentRoundNum = 1;
let loopRunning = false; // guards against starting duplicate render loops

const keys = { w: false, a: false, s: false, d: false, ' ': false };

// ---- LOBBY LOGIC ----
readyBtn.addEventListener('click', () => {
    socket.emit('readyUp');
    readyBtn.innerText = "Ready!";
    readyBtn.disabled = true;
});

startBtn.addEventListener('click', () => { socket.emit('forceStart'); });

socket.on('updatePlayers', (serverPlayers) => {
    players = serverPlayers;
    if (gameState === 'lobby') {
        playerListUI.innerHTML = '';
        let readyCount = 0;
        for (let id in players) {
            let p = players[id];
            if (p.isReady) readyCount++;
            playerListUI.innerHTML += `<h3 style="color: ${p.color}">Player ${id.substring(0, 4)} - ${p.isReady ? 'READY' : 'Waiting...'}</h3>`;
        }
        if (readyCount >= 2) startBtn.style.display = 'inline-block';
    }
});

socket.on('countdownState', (data) => {
    gameState = 'countdown';
    currentCountdown = data.timer;
    platforms = data.map;
    currentRoundNum = data.round;
    lobbyUI.style.display = 'none';
    canvas.style.display = 'block';

    // countdownState fires once per second (3, 2, 1) and again every new
    // round — only ever start the render/input loop once, or these would
    // stack into more and more parallel loops each round, each spamming
    // its own playerAction packets. That compounding was the real source
    // of the lag that got worse the longer a match went on.
    if (!loopRunning) {
        loopRunning = true;
        requestAnimationFrame(gameLoop);
    }
});

socket.on('startGame', (data) => {
    gameState = 'playing';
    platforms = data.map;
    currentRoundNum = data.round;
});

// ---- INPUT HANDLING ----
window.addEventListener('keydown', (e) => { if (keys.hasOwnProperty(e.key.toLowerCase())) keys[e.key.toLowerCase()] = true; });
window.addEventListener('keyup', (e) => { if (keys.hasOwnProperty(e.key.toLowerCase())) keys[e.key.toLowerCase()] = false; });

socket.on('updatePositions', (data) => {
    players = data.players;
    projectiles = data.projectiles || [];
    weaponPickups = data.weaponPickups || [];
    lavaY = (data.lavaY === undefined) ? null : data.lavaY;
});

// ---- DRAWING ENGINE ----
const GUN_LABELS = { Pistol: 'PST', SMG: 'SMG', Shotgun: 'SHG', Sniper: 'SNP', Rocket: 'RKT' };

function drawStickman(p) {
    if (!p.isAlive) return;

    const x = p.x;
    const y = p.y;
    const facing = p.facing || 1;
    const airborne = !p.grounded;
    const moving = Math.abs(p.vx) > 10 && p.grounded;
    const walkCycle = moving ? Math.sin(Date.now() / 80) * 14 : 0;

    ctx.save();

    // Slight lean in the direction of travel for a livelier run
    const lean = p.grounded ? Math.max(-0.12, Math.min(0.12, p.vx / 2800)) : 0;
    ctx.translate(x, y);
    ctx.rotate(lean);
    ctx.translate(-x, -y);

    ctx.strokeStyle = p.color;
    ctx.fillStyle = p.color;
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Head
    ctx.beginPath();
    ctx.arc(x, y - 42, 10, 0, Math.PI * 2);
    ctx.stroke();

    // Face dot (shows facing direction)
    ctx.fillStyle = '#111';
    ctx.beginPath();
    ctx.arc(x + facing * 4, y - 43, 1.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.color;

    // Torso
    ctx.beginPath();
    ctx.moveTo(x, y - 31);
    ctx.lineTo(x, y - 15);
    ctx.stroke();

    // Legs
    ctx.beginPath();
    if (airborne) {
        // Tucked jump pose
        ctx.moveTo(x, y - 15); ctx.lineTo(x - 8, y - 4);
        ctx.moveTo(x, y - 15); ctx.lineTo(x + 10 * facing, y - 6);
    } else {
        ctx.moveTo(x, y - 15); ctx.lineTo(x - 10 + walkCycle, y);
        ctx.moveTo(x, y - 15); ctx.lineTo(x + 10 - walkCycle, y);
    }
    ctx.stroke();

    // Arms + weapon/punch
    ctx.beginPath();
    ctx.moveTo(x, y - 26);
    if (p.punching) {
        ctx.strokeStyle = '#fff';
        ctx.lineTo(x + facing * 34, y - 26);
        ctx.stroke();
        ctx.beginPath();
        ctx.fillStyle = '#fff';
        ctx.arc(x + facing * 36, y - 26, 4, 0, Math.PI * 2);
        ctx.fill();
    } else if (p.weapon) {
        ctx.lineTo(x + facing * 20, y - 24);
        ctx.stroke();
        // gun body
        ctx.fillStyle = '#222';
        ctx.fillRect(facing > 0 ? x + 12 : x - 12 - 22, y - 28, 22, 7);
    } else {
        ctx.lineTo(x - 14, y - 12);
        ctx.moveTo(x, y - 26);
        ctx.lineTo(x + 14, y - 12);
        ctx.stroke();
    }

    ctx.restore();

    // Damage % (screen-space, not rotated)
    let dmgColor = '#fff';
    if (p.damage > 100) dmgColor = '#ff1744';
    else if (p.damage > 60) dmgColor = '#ff9100';
    ctx.fillStyle = dmgColor;
    ctx.font = 'bold 14px Arial';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.floor(p.damage)}%`, x, y - 62);

    if (p.weapon) {
        ctx.fillStyle = '#ffd740';
        ctx.font = 'bold 11px Arial';
        ctx.fillText(GUN_LABELS[p.weapon] || p.weapon, x, y - 75);
    }
}

function drawProjectile(b) {
    ctx.fillStyle = b.color || '#fff';
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.size || 4, 0, Math.PI * 2);
    ctx.fill();
    // little motion trail
    ctx.strokeStyle = b.color || '#fff';
    ctx.globalAlpha = 0.4;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - Math.sign(b.vx) * 14, b.y);
    ctx.stroke();
    ctx.globalAlpha = 1;
}

function drawWeaponPickup(pk) {
    ctx.save();
    ctx.translate(pk.x, pk.y - 8);
    ctx.rotate(Math.sin(Date.now() / 300) * 0.15);
    ctx.fillStyle = '#333';
    ctx.fillRect(-16, -6, 32, 12);
    ctx.fillStyle = '#ffd740';
    ctx.font = 'bold 9px Arial';
    ctx.textAlign = 'center';
    ctx.fillText(GUN_LABELS[pk.gun] || pk.gun, 0, 3);
    ctx.restore();
}

function drawLava(y) {
    const grad = ctx.createLinearGradient(0, y, 0, canvas.height);
    grad.addColorStop(0, '#ffab00');
    grad.addColorStop(0.15, '#ff3d00');
    grad.addColorStop(1, '#b71c1c');
    ctx.fillStyle = grad;
    ctx.fillRect(0, y, canvas.width, canvas.height - y);

    // shimmering surface line
    ctx.strokeStyle = '#ffe082';
    ctx.lineWidth = 3;
    ctx.beginPath();
    for (let px = 0; px <= canvas.width; px += 20) {
        const wob = Math.sin(Date.now() / 200 + px / 30) * 4;
        if (px === 0) ctx.moveTo(px, y + wob);
        else ctx.lineTo(px, y + wob);
    }
    ctx.stroke();
}

function drawScoreboard() {
    ctx.font = 'bold 18px Arial';
    ctx.textAlign = 'left';
    let i = 0;
    for (let id in players) {
        let p = players[id];
        ctx.fillStyle = p.color;
        ctx.fillText(`P${i + 1}: ${p.score}`, 20 + (i * 130), 28);
        i++;
    }
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'right';
    ctx.font = 'bold 16px Arial';
    ctx.fillText(`Round ${currentRoundNum}`, canvas.width - 15, 28);
}

function gameLoop() {
    if (gameState === 'playing') {
        socket.emit('playerAction', {
            up: keys['w'], down: keys['s'], left: keys['a'], right: keys['d'], punch: keys[' ']
        });
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Platforms
    ctx.fillStyle = "#4a4a4a";
    platforms.forEach(plat => {
        ctx.fillRect(plat.x, plat.y, plat.w, plat.h);
        ctx.strokeStyle = "#8a8a8a";
        ctx.strokeRect(plat.x, plat.y, plat.w, plat.h);
    });

    weaponPickups.forEach(drawWeaponPickup);
    projectiles.forEach(drawProjectile);

    for (let id in players) drawStickman(players[id]);

    if (lavaY !== null) drawLava(lavaY);

    drawScoreboard();

    if (gameState === 'countdown') {
        ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.fillStyle = "white";
        ctx.font = "bold 80px Arial";
        ctx.textAlign = "center";
        ctx.fillText(currentCountdown, canvas.width / 2, canvas.height / 2);
        ctx.font = "bold 20px Arial";
        ctx.fillText(`Round ${currentRoundNum}`, canvas.width / 2, canvas.height / 2 + 50);
    }

    requestAnimationFrame(gameLoop);
}
