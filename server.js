const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

// --- WORLD SIZE (must match client canvas) ---
const WORLD = { width: 800, height: 500 };

// --- PHYSICS & GAME SETTINGS ---
const PHYSICS_CONFIG = {
    gravity: 1800,
    jumpForce: -780,
    jumpCutoff: 0.4,
    dropThroughTime: 0.25,
    moveAccel: 2500,
    maxRunSpeed: 350,
    maxFallSpeed: 1000,
    frictionGround: 12,
    frictionAir: 4,
    coyoteTime: 0.1,
    jumpBufferTime: 0.15
};

const STICKMAN = { width: 20, height: 40 };

let players = {};
let gameState = 'lobby';
let countdownTimer = 3;
let playerJoinCount = 0;

const colors = ['#ff5252', '#4fc3f7', '#ffd740', '#69f0ae'];

// --- LEVEL LAYOUTS (cycled through, then remixed as rounds climb) ---
const LEVELS = [
    [ { x: 0, y: 460, w: 800, h: 40 }, { x: 150, y: 340, w: 150, h: 20 }, { x: 500, y: 340, w: 150, h: 20 }, { x: 350, y: 200, w: 100, h: 20 } ],
    [ { x: 0, y: 460, w: 250, h: 40 }, { x: 550, y: 460, w: 250, h: 40 }, { x: 350, y: 320, w: 100, h: 20 }, { x: 150, y: 200, w: 120, h: 20 }, { x: 530, y: 200, w: 120, h: 20 } ],
    [ { x: 0, y: 460, w: 800, h: 40 }, { x: 80, y: 330, w: 160, h: 20 }, { x: 320, y: 260, w: 160, h: 20 }, { x: 560, y: 330, w: 160, h: 20 } ],
    [ { x: 50, y: 420, w: 180, h: 20 }, { x: 620, y: 420, w: 180, h: 20 }, { x: 300, y: 340, w: 200, h: 20 }, { x: 100, y: 220, w: 150, h: 20 }, { x: 550, y: 220, w: 150, h: 20 } ],
    [ { x: 0, y: 460, w: 320, h: 40 }, { x: 480, y: 460, w: 320, h: 40 }, { x: 240, y: 380, w: 320, h: 20 }, { x: 100, y: 260, w: 140, h: 20 }, { x: 560, y: 260, w: 140, h: 20 }, { x: 330, y: 160, w: 140, h: 20 } ],
    [ { x: 0, y: 460, w: 800, h: 40 }, { x: 200, y: 380, w: 100, h: 20 }, { x: 500, y: 380, w: 100, h: 20 }, { x: 350, y: 300, w: 100, h: 20 }, { x: 150, y: 200, w: 100, h: 20 }, { x: 550, y: 200, w: 100, h: 20 } ]
];

// --- WEAPONS (unlocked from round 15 onward) ---
const GUNS = [
    { name: 'Pistol',   color: '#bdbdbd', speed: 950,  damage: 34,  oneShot: false, fireRate: 0.35, size: 4 },
    { name: 'SMG',      color: '#ffb300', speed: 1050, damage: 22,  oneShot: false, fireRate: 0.10, size: 3 },
    { name: 'Shotgun',  color: '#e53935', speed: 780,  damage: 999, oneShot: true,  fireRate: 0.85, size: 6 },
    { name: 'Sniper',   color: '#37474f', speed: 1700, damage: 999, oneShot: true,  fireRate: 1.1,  size: 3 },
    { name: 'Rocket',   color: '#8e24aa', speed: 560,  damage: 999, oneShot: true,  fireRate: 1.4,  size: 8 }
];

let roundNumber = 1;
let currentRound = buildRound(roundNumber);
let projectiles = [];
let weaponPickups = [];
let pickupIdCounter = 0;
let projectileIdCounter = 0;

function buildRound(n) {
    const layout = LEVELS[(n - 1) % LEVELS.length].map(p => ({ ...p }));
    const gunsEnabled = n >= 15;
    const lavaChance = n >= 20 ? Math.min(0.2 + (n - 20) * 0.04, 0.85) : 0;
    const lavaEnabled = Math.random() < lavaChance;
    return {
        platforms: layout,
        gunsEnabled,
        lavaEnabled,
        lavaY: WORLD.height + 60,
        lavaDelay: 2.5,
        lavaSpeed: 18 + Math.min(n - 20, 20) * 1.5,
        gunSpawnTimer: gunsEnabled ? 3 : Infinity
    };
}

io.on('connection', (socket) => {
    if (Object.keys(players).length >= 3) return socket.disconnect();

    players[socket.id] = {
        id: socket.id,
        x: 200 + (Object.keys(players).length * 100),
        y: 100,
        vx: 0, vy: 0,
        prevX: 200, prevY: 100,
        color: colors[playerJoinCount % colors.length],
        facing: 1,
        isReady: false, isAlive: true, score: 0, damage: 0,

        grounded: false,
        isJumping: false,
        coyoteTimer: 0,
        jumpBufferTimer: 0,
        dropThroughTimer: 0,

        punching: false,
        punchCooldown: 0,
        gunCooldown: 0,
        weapon: null,

        keys: { left: false, right: false, up: false, punch: false },
        rawKeys: { left: false, right: false, up: false, punch: false }
    };

    playerJoinCount++;
    io.emit('updatePlayers', players);

    socket.on('readyUp', () => {
        if (players[socket.id]) players[socket.id].isReady = true;
        io.emit('updatePlayers', players);
    });

    socket.on('forceStart', () => {
        const readyCount = Object.values(players).filter(p => p.isReady).length;
        if (readyCount >= 2 && gameState === 'lobby') {
            startCountdown();
        }
    });

    socket.on('playerAction', (actionData) => {
        const p = players[socket.id];
        if (!p) return;

        // Edge-detect the jump press RIGHT HERE, on receipt of the packet.
        // Doing this inside the physics tick instead used to race against
        // the fact that the client sends a packet every animation frame,
        // which could eat the rising edge before the tick ever saw it —
        // that's why jumping used to just not work.
        if (actionData.up && !p.rawKeys.up) {
            p.jumpBufferTimer = PHYSICS_CONFIG.jumpBufferTime;
        }

        p.rawKeys = { ...actionData };
        p.keys = actionData;
    });

    socket.on('disconnect', () => {
        delete players[socket.id];
        io.emit('updatePlayers', players);
    });
});

function startCountdown() {
    gameState = 'countdown';
    countdownTimer = 3;
    projectiles = [];
    weaponPickups = [];
    io.emit('countdownState', {
        timer: countdownTimer,
        map: currentRound.platforms,
        round: roundNumber,
        gunsEnabled: currentRound.gunsEnabled,
        lavaEnabled: currentRound.lavaEnabled
    });

    let interval = setInterval(() => {
        countdownTimer--;
        if (countdownTimer <= 0) {
            clearInterval(interval);
            gameState = 'playing';
            io.emit('startGame', {
                map: currentRound.platforms,
                round: roundNumber,
                gunsEnabled: currentRound.gunsEnabled,
                lavaEnabled: currentRound.lavaEnabled
            });
        } else {
            io.emit('countdownState', {
                timer: countdownTimer,
                map: currentRound.platforms,
                round: roundNumber,
                gunsEnabled: currentRound.gunsEnabled,
                lavaEnabled: currentRound.lavaEnabled
            });
        }
    }, 1000);
}

function landOnPlatforms(entity, platforms, halfWidth) {
    for (let plat of platforms) {
        if (entity.x + halfWidth > plat.x && entity.x - halfWidth < plat.x + plat.w) {
            if (entity.vy >= 0 && entity.prevY <= plat.y && entity.y >= plat.y) {
                entity.y = plat.y;
                entity.vy = 0;
                return true;
            }
        }
    }
    return false;
}

// ---- PHYSICS ENGINE LOOP (Fixed 60Hz Timestep) ----
const TICK_RATE = 60;
const dt = 1 / TICK_RATE;

setInterval(() => {
    if (gameState !== 'playing') return;

    let activePlayers = Object.values(players);
    const platforms = currentRound.platforms;

    // --- Lava ---
    if (currentRound.lavaEnabled) {
        if (currentRound.lavaDelay > 0) {
            currentRound.lavaDelay -= dt;
        } else {
            currentRound.lavaY = Math.max(90, currentRound.lavaY - currentRound.lavaSpeed * dt);
        }
    }

    // --- Weapon pickup spawning ---
    if (currentRound.gunsEnabled) {
        currentRound.gunSpawnTimer -= dt;
        if (currentRound.gunSpawnTimer <= 0 && weaponPickups.length < 3) {
            const gunType = GUNS[Math.floor(Math.random() * GUNS.length)];
            weaponPickups.push({
                id: 'pk' + (pickupIdCounter++),
                x: 60 + Math.random() * (WORLD.width - 120),
                y: 20,
                vy: 0,
                prevY: 20,
                landed: false,
                gun: gunType.name
            });
            currentRound.gunSpawnTimer = 5 + Math.random() * 5;
        }
    }

    // Fall + land the pickups
    for (let pk of weaponPickups) {
        if (pk.landed) continue;
        pk.prevY = pk.y;
        pk.vy += PHYSICS_CONFIG.gravity * dt;
        pk.y += pk.vy * dt;
        if (landOnPlatforms(pk, platforms, 10)) pk.landed = true;
        if (pk.y > WORLD.height + 40) pk.landed = true; // safety: stop falling forever
    }

    for (let id in players) {
        let p = players[id];
        if (!p.isAlive) continue;

        p.prevX = p.x;
        p.prevY = p.y;

        // 1. Timers
        if (p.grounded) p.coyoteTimer = PHYSICS_CONFIG.coyoteTime;
        else p.coyoteTimer -= dt;

        p.jumpBufferTimer -= dt;

        // 2. Horizontal Movement
        let accel = p.grounded ? PHYSICS_CONFIG.moveAccel : (PHYSICS_CONFIG.moveAccel * 0.7);
        if (p.keys.left) { p.vx -= accel * dt; p.facing = -1; }
        if (p.keys.right) { p.vx += accel * dt; p.facing = 1; }

        let friction = p.grounded ? PHYSICS_CONFIG.frictionGround : PHYSICS_CONFIG.frictionAir;
        p.vx -= p.vx * friction * dt;

        if (p.vx > PHYSICS_CONFIG.maxRunSpeed) p.vx = PHYSICS_CONFIG.maxRunSpeed;
        if (p.vx < -PHYSICS_CONFIG.maxRunSpeed) p.vx = -PHYSICS_CONFIG.maxRunSpeed;

        // 3. Jumping & Gravity
        if (p.jumpBufferTimer > 0 && p.coyoteTimer > 0) {
            p.vy = PHYSICS_CONFIG.jumpForce;
            p.jumpBufferTimer = 0;
            p.coyoteTimer = 0;
            p.grounded = false;
            p.isJumping = true;
        }

        if (!p.keys.up && p.vy < 0 && p.isJumping) {
            p.vy *= PHYSICS_CONFIG.jumpCutoff;
            p.isJumping = false;
        }

        p.vy += PHYSICS_CONFIG.gravity * dt;
        if (p.vy > PHYSICS_CONFIG.maxFallSpeed) p.vy = PHYSICS_CONFIG.maxFallSpeed;

        // 4. Horizontal position & collisions
        p.x += p.vx * dt;
        for (let plat of platforms) {
            if (p.x + (STICKMAN.width / 2) > plat.x && p.x - (STICKMAN.width / 2) < plat.x + plat.w &&
                p.y > plat.y && p.y - STICKMAN.height < plat.y + plat.h) {
                if (p.vx > 0) { p.x = plat.x - (STICKMAN.width / 2); p.vx = 0; }
                else if (p.vx < 0) { p.x = plat.x + plat.w + (STICKMAN.width / 2); p.vx = 0; }
            }
        }
        if (p.x < STICKMAN.width / 2) { p.x = STICKMAN.width / 2; p.vx = 0; }
        if (p.x > WORLD.width - STICKMAN.width / 2) { p.x = WORLD.width - STICKMAN.width / 2; p.vx = 0; }

        // 5. Vertical position & collisions
        // Holding S/down while grounded drops you through any platform that
        // isn't the solid floor (h === 40), so you can bail out of — or
        // chase someone off — a platform instead of it being campable.
        if (p.keys.down && p.grounded && p.dropThroughTimer <= 0) {
            p.dropThroughTimer = PHYSICS_CONFIG.dropThroughTime;
            p.grounded = false;
        }
        if (p.dropThroughTimer > 0) p.dropThroughTimer -= dt;

        p.y += p.vy * dt;
        p.grounded = false;

        for (let plat of platforms) {
            const solid = plat.h >= 40;
            if (!solid && p.dropThroughTimer > 0) continue;

            if (p.x + (STICKMAN.width / 2) > plat.x && p.x - (STICKMAN.width / 2) < plat.x + plat.w) {
                if (p.vy >= 0 && p.prevY <= plat.y && p.y >= plat.y) {
                    p.y = plat.y;
                    p.vy = 0;
                    p.grounded = true;
                    p.isJumping = false;
                }
                else if (p.vy < 0 && p.prevY - STICKMAN.height >= plat.y + plat.h && p.y - STICKMAN.height <= plat.y + plat.h) {
                    p.y = plat.y + plat.h + STICKMAN.height;
                    p.vy = 0;
                }
            }
        }

        // 6. Weapon pickup
        if (!p.weapon) {
            for (let i = weaponPickups.length - 1; i >= 0; i--) {
                const pk = weaponPickups[i];
                if (pk.landed && Math.hypot(pk.x - p.x, pk.y - p.y) < 34) {
                    p.weapon = pk.gun;
                    p.gunCooldown = 0.15;
                    weaponPickups.splice(i, 1);
                }
            }
        }

        // 7. Combat: gun or fists
        if (p.gunCooldown > 0) p.gunCooldown -= dt;
        if (p.punchCooldown > 0) p.punchCooldown -= dt;

        if (p.keys.punch && p.weapon && p.gunCooldown <= 0) {
            const gun = GUNS.find(g => g.name === p.weapon);
            p.gunCooldown = gun.fireRate;
            projectiles.push({
                id: 'pr' + (projectileIdCounter++),
                x: p.x + p.facing * 22,
                y: p.y - 24,
                vx: gun.speed * p.facing,
                vy: 0,
                gun: gun.name,
                color: gun.color,
                damage: gun.damage,
                oneShot: gun.oneShot,
                size: gun.size,
                ownerId: id
            });
        } else if (p.keys.punch && !p.weapon && p.punchCooldown <= 0) {
            p.punching = true;
            p.punchCooldown = 0.35;
            // Generous box: reaches well out in front, but also covers a
            // chunk of space behind/around you so point-blank / "inside
            // each other" situations still land — direction only decides
            // knockback, not whether the hit counts.
            const forwardReach = 62;
            const backReach = 26;
            const hitX1 = p.facing > 0 ? p.x - backReach : p.x - forwardReach;
            const hitX2 = p.facing > 0 ? p.x + forwardReach : p.x + backReach;
            for (let otherId in players) {
                if (otherId !== id && players[otherId].isAlive) {
                    let target = players[otherId];
                    const withinX = target.x > hitX1 && target.x < hitX2;
                    const withinY = target.y > p.y - STICKMAN.height - 20 && target.y < p.y + 20;
                    if (withinX && withinY) {
                        target.damage += 15;
                        let kx = 300 + (target.damage * 4);
                        let ky = -200 - (target.damage * 3);
                        target.vx = (target.x >= p.x) ? kx : -kx;
                        target.vy = ky;
                    }
                }
            }
        }
        if (p.punchCooldown < 0.2) p.punching = false;

        // 8. Death conditions
        if (p.y > WORLD.height + 200 || p.damage >= 150) p.isAlive = false;
        if (currentRound.lavaEnabled && p.y > currentRound.lavaY) p.isAlive = false;
    }

    // --- Projectiles ---
    for (let i = projectiles.length - 1; i >= 0; i--) {
        const b = projectiles[i];
        b.x += b.vx * dt;
        b.y += b.vy * dt;

        let hit = false;

        for (let id in players) {
            if (id === b.ownerId) continue;
            const target = players[id];
            if (!target.isAlive) continue;
            if (b.x > target.x - 14 && b.x < target.x + 14 &&
                b.y > target.y - STICKMAN.height - 6 && b.y < target.y + 6) {
                if (b.oneShot) {
                    target.isAlive = false;
                } else {
                    target.damage += b.damage;
                    let kx = 250 + (target.damage * 3);
                    target.vx = (target.x >= b.x) ? kx : -kx;
                    target.vy = -150;
                }
                hit = true;
                break;
            }
        }

        if (!hit) {
            for (let plat of platforms) {
                if (b.x > plat.x && b.x < plat.x + plat.w && b.y > plat.y && b.y < plat.y + plat.h) {
                    hit = true;
                    break;
                }
            }
        }

        if (hit || b.x < -30 || b.x > WORLD.width + 30 || b.y < -30 || b.y > WORLD.height + 30) {
            projectiles.splice(i, 1);
        }
    }

    // --- ROUND LOGIC ---
    if (activePlayers.length > 1) {
        let alivePlayers = activePlayers.filter(p => p.isAlive);
        if (alivePlayers.length <= 1) {
            if (alivePlayers.length === 1) alivePlayers[0].score += 1;

            roundNumber++;
            currentRound = buildRound(roundNumber);

            activePlayers.forEach((p, idx) => {
                p.isAlive = true; p.damage = 0; p.vx = 0; p.vy = 0;
                p.x = 200 + (idx * 150); p.y = 100;
                p.weapon = null; p.gunCooldown = 0; p.punchCooldown = 0;
                p.jumpBufferTimer = 0; p.coyoteTimer = 0; p.dropThroughTimer = 0;
            });

            startCountdown();
        }
    }

    // Only send what the client actually renders — cuts the per-tick
    // payload size noticeably (no keys/rawKeys/timers/prevX/prevY).
    const slimPlayers = {};
    for (let id in players) {
        const p = players[id];
        slimPlayers[id] = {
            x: p.x, y: p.y, vx: p.vx, color: p.color, facing: p.facing,
            isAlive: p.isAlive, score: p.score, damage: p.damage,
            grounded: p.grounded, punching: p.punching, weapon: p.weapon
        };
    }

    io.emit('updatePositions', {
        players: slimPlayers,
        projectiles,
        weaponPickups,
        lavaY: currentRound.lavaEnabled ? currentRound.lavaY : null
    });
}, 1000 / TICK_RATE);

server.listen(3000, () => console.log('Server on port 3000'));
