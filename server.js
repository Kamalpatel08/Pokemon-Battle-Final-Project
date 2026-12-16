const express = require("express");
const http = require("http");
const fs = require("fs");
const crypto = require("crypto"); // built into Node, used to hash passwords
const { WebSocketServer } = require("ws");
const gameData = require("./data/game.json");
const { mons, moves, items } = gameData;

const app = express();
app.use(express.static("public")); // data/ is NOT public
const server = http.createServer(app);
const websocket = new WebSocketServer({ server, maxPayload: 2000 });

const FILE = __dirname + "/data/accounts.json";
let db = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE)) : {};
const sessions = Object.create(null); // username -> {token, socket, seen}
const games = Object.create(null);    // username -> waiting room or battle
const TIMEOUT = 15000;
const CHART = { fire: { grass: 2, water: 0.5 }, water: { fire: 2, grass: 0.5 }, grass: { water: 2, fire: 0.5 } };

// Change a copy and write it first, so a failed save changes nothing
function save(change) {
    const copy = structuredClone(db);
    change(copy);
    fs.writeFileSync(FILE + ".tmp", JSON.stringify(copy, null, 2));
    fs.renameSync(FILE + ".tmp", FILE);
    db = copy;
}
const hash = (password, salt) => crypto.scryptSync(password, salt, 32).toString("hex");
const stale = (name, limit = TIMEOUT) => Date.now() - (sessions[name]?.seen || 0) > limit;

function send(name, msg) {
    const socket = sessions[name]?.socket;
    if (socket?.readyState === 1) socket.send(JSON.stringify(msg));
}
// Public account info only (never the password hash)
function info(name) {
    const { salt, passwordHash, ...safe } = db[name];
    const board = Object.keys(db).map((n) => [n, db[n].wins])
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return { account: { ...safe, name, rank: board.findIndex((r) => r[0] === name) + 1 }, board };
}
const update = (name, note) => send(name, { type: "account", note, ...info(name) });

// ---------- Battle rules (shared by computer and PvP) ----------
function makeSide(name, team) {
    return { name, active: 0, action: null, mons: team.map((id) =>
        ({ id, hp: mons[id].hp, pp: mons[id].moves.map((m) => moves[m][2]), boost: 0 })) };
}
const current = (side) => side.mons[side.active];
const needsSwitch = (side) => !current(side).hp && side.mons.some((m) => m.hp);
const view = (game) => game.sides.map((s) => [s.active, s.mons.map((m) => m.hp)]);
const event = (game, text, anim, side) => ({ text, anim, side, view: view(game) });

function push(game, events = []) {
    game.sides.forEach((s, i) => {
        if (!s.name) return;
        // The opponent's chosen action is never sent
        const sides = game.sides.map(({ name, active, mons }) => ({ name: name || "Computer", active, mons }));
        send(s.name, { type: "battle", me: i, turn: game.turn, sides, events, over: game.over,
            waiting: Boolean(s.action), account: info(s.name).account });
    });
}

function start(first, second) {
    const computerTeam = Object.keys(mons).sort(() => Math.random() - 0.5).slice(0, db[first].team.length);
    const game = { turn: 1, over: null, sides: [makeSide(first, db[first].team),
        makeSide(second, second ? db[second].team : computerTeam)] };
    games[first] = game;
    if (second) games[second] = game;
    push(game, [event(game, "Battle start!")]);
}

// winner is 0 or 1, or null for a disrupted battle (no win, loss or coins)
function finish(game, winner, events = []) {
    if (game.over !== null) return; // rewards can only happen once
    if (winner !== null) save((copy) => game.sides.forEach((s, i) => {
        if (!s.name) return;
        if (i === winner) { copy[s.name].wins++; copy[s.name].coins += 100; }
        else copy[s.name].losses++;
    }));
    game.over = winner === null ? "disrupted" : winner;
    game.sides.forEach((s) => delete games[s.name]);
    push(game, events);
}

function valid(side, action) {
    const mon = current(side), i = action.i;
    if (action.kind === "switch") return Number.isInteger(i) && i !== side.active && side.mons[i]?.hp > 0;
    if (!mon.hp) return false;
    if (action.kind === "move") return i === -1 ? mon.pp.every((p) => !p) : [0, 1, 2, 3].includes(i) && mon.pp[i] > 0;
    if (action.kind === "item") return Object.hasOwn(items, i) && db[side.name]?.items[i] > 0 &&
        (i === "xspeed" || mon.hp < mons[mon.id].hp);
    return false;
}

function computerAction(side) {
    const usable = [0, 1, 2, 3].filter((i) => current(side).pp[i] > 0);
    return { kind: "move", i: usable.length ? usable[Math.floor(Math.random() * usable.length)] : -1 };
}

function choose(game, i, action) {
    const side = game.sides[i], foe = game.sides[1 - i];
    if (side.action || !valid(side, action)) return;
    if (needsSwitch(side)) { // replacing a fainted Pokemon is free
        if (action.kind !== "switch") return;
        side.active = action.i;
        return push(game, [event(game, `${current(side).id} was sent out!`, "slide", i)]);
    }
    if (needsSwitch(foe)) return;
    side.action = action;
    if (!foe.name) foe.action = computerAction(foe);
    if (foe.action) resolve(game);
    else push(game);
}

// Switches and items go first, then attacks by Speed (tie: room creator first)
function resolve(game) {
    const events = [];
    const log = (text, anim, side) => events.push(event(game, text, anim, side));
    const priority = (s) => s.action.kind === "move" ? mons[current(s).id].speed + current(s).boost : 1000;
    const order = [0, 1].sort((a, b) => priority(game.sides[b]) - priority(game.sides[a]));
    // Remove used items from storage before changing the battle
    save((copy) => game.sides.forEach((s) => { if (s.action.kind === "item") copy[s.name].items[s.action.i]--; }));

    for (const i of order) {
        const side = game.sides[i], foe = game.sides[1 - i], { kind, i: pick } = side.action;
        const mon = current(side), target = current(foe);
        if (!mon.hp) continue; // fainted before its turn
        if (kind === "switch") {
            side.active = pick;
            log(`${mon.id} switched out for ${current(side).id}!`, "slide", i);
        } else if (kind === "item") {
            if (pick === "xspeed") mon.boost += 30;
            else mon.hp = Math.min(mons[mon.id].hp, mon.hp + (pick === "potion" ? 30 : 60));
            log(`${mon.id} used ${items[pick].name}!`, "heal", i);
        } else if (target.hp) {
            const name = pick < 0 ? "Struggle" : mons[mon.id].moves[pick];
            const [type, power] = pick < 0 ? ["normal", 10] : moves[name];
            if (pick >= 0) mon.pp[pick]--;
            const times = CHART[type]?.[mons[target.id].type] ?? 1;
            const damage = Math.max(1, Math.floor(power * times));
            log(`${mon.id} used ${name}!`, "attack", i);
            target.hp = Math.max(0, target.hp - damage);
            if (times > 1) log("It was super effective!", "flash", 1 - i);
            if (times < 1) log("It was not very effective.");
            log(`${target.id} took ${damage} damage!`, "hit", 1 - i);
            if (!target.hp) log(`${target.id} fainted!`, "faint", 1 - i);
        }
    }
    game.sides.forEach((s) => s.action = null);
    game.turn++;
    const loser = game.sides.findIndex((s) => s.mons.every((m) => !m.hp));
    if (loser >= 0) return finish(game, 1 - loser, events);
    game.sides.forEach((s, i) => {
        if (s.name || !needsSwitch(s)) return;
        s.active = s.mons.findIndex((m) => m.hp);
        log(`The computer sent out ${current(s).id}!`, "slide", i);
    });
    push(game, events);
}

// Intentional leave (Forfeit, Main Menu or Logout)
function quit(name) {
    const game = games[name];
    if (!game) return;
    if (!game.sides || !game.sides[1].name) return delete games[name]; // room or computer battle
    const i = game.sides.findIndex((s) => s.name === name);
    // If the opponent has already gone silent, nobody wins
    finish(game, stale(game.sides[1 - i].name, 8000) ? null : 1 - i);
}

// ---------- Messages from browsers ----------
function handle(socket, msg) {
    const reply = (data) => socket.send(JSON.stringify(data));
    const fail = (text) => reply({ type: "error", text });
    const signIn = (name) => {
        const old = sessions[name]?.socket;
        if (old && old !== socket && old.readyState === 1) old.send(JSON.stringify({ type: "kicked" }));
        sessions[name] = { token: crypto.randomUUID(), socket, seen: Date.now() };
        socket.user = name;
        reply({ type: "login", token: sessions[name].token, data: gameData, ...info(name) });
    };

    if (msg.type === "register" || msg.type === "login") {
        const name = String(msg.name), password = String(msg.password);
        if (!/^[A-Za-z0-9]{3,15}$/.test(name)) return fail("Username: 3-15 letters or numbers.");
        if (password.length < 4) return fail("Password: at least 4 characters.");
        if (msg.type === "register") {
            if (Object.hasOwn(db, name)) return fail("That username is taken.");
            if (!["Charmander", "Squirtle", "Bulbasaur"].includes(msg.starter)) return fail("Choose a starter.");
            const salt = crypto.randomBytes(16).toString("hex");
            save((copy) => copy[name] = { salt, passwordHash: hash(password, salt), starter: msg.starter,
                owned: [msg.starter], team: [msg.starter], items: { potion: 1, super: 0, xspeed: 0 },
                wins: 0, losses: 0, coins: 0 });
        } else if (!Object.hasOwn(db, name) || hash(password, db[name].salt) !== db[name].passwordHash) {
            return fail("Wrong username or password.");
        }
        if (games[name]) return fail("This account is in a battle. Try again in 20 seconds.");
        return signIn(name);
    }
    if (msg.type === "resume") { // same page reconnecting after a network drop
        const name = Object.keys(sessions).find((n) => sessions[n].token === msg.token);
        if (!name) return reply({ type: "kicked" });
        Object.assign(sessions[name], { socket, seen: Date.now() });
        socket.user = name;
        reply({ type: "resumed", inGame: Boolean(games[name]), ...info(name) });
        if (games[name]?.sides) push(games[name]);
        return;
    }

    const name = socket.user;
    if (!name || sessions[name]?.socket !== socket) return fail("Please log in.");
    sessions[name].seen = Date.now();
    const user = db[name], game = games[name];

    if (msg.type === "ping") return reply({ type: "pong" });
    if (msg.type === "refresh") return update(name);
    if (msg.type === "quit") { quit(name); return update(name); }
    if (msg.type === "logout") {
        save(() => {}); // if storage fails, this throws and the user stays logged in
        quit(name);
        delete sessions[name];
        return reply({ type: "bye" });
    }
    if (msg.type === "act") {
        if (game?.sides && msg.turn === game.turn)
            choose(game, game.sides.findIndex((s) => s.name === name), { kind: msg.kind, i: msg.i });
        return;
    }
    if (game) return fail("Finish or leave your current game first.");
    if (msg.type === "team") {
        const team = msg.team;
        if (!Array.isArray(team) || team.length < 1 || team.length > 3 || !team.includes(user.starter) ||
            new Set(team).size !== team.length || !team.every((id) => user.owned.includes(id)))
            return fail("A team is 1-3 different owned Pokemon, including your starter.");
        save((copy) => copy[name].team = team);
        return update(name, "Team saved.");
    }
    if (msg.type === "buy") {
        const isItem = Object.hasOwn(items, msg.id);
        const product = isItem ? items[msg.id] : Object.hasOwn(mons, msg.id) && mons[msg.id];
        if (!product) return fail("No such item.");
        if (!isItem && user.owned.includes(msg.id)) return fail("You already own it.");
        if (user.coins < product.price) return fail("Not enough coins.");
        save((copy) => {
            copy[name].coins -= product.price;
            if (isItem) copy[name].items[msg.id]++;
            else copy[name].owned.push(msg.id);
        });
        return update(name, "Purchase complete!");
    }
    if (msg.type === "cpu") return start(name, null);
    if (msg.type === "create") {
        const code = crypto.randomBytes(3).toString("hex").toUpperCase();
        games[name] = { code, host: name };
        return reply({ type: "room", code });
    }
    if (msg.type === "join") {
        const code = String(msg.code).trim().toUpperCase();
        const room = Object.values(games).find((g) => g.code === code);
        if (!room || stale(room.host)) return fail("Room not found, full or expired.");
        if (room.host === name) return fail("You cannot battle yourself.");
        delete games[room.host];
        return start(room.host, name);
    }
}

websocket.on("connection", (socket) => {
    socket.on("error", () => {});
    socket.on("message", (data) => {
        try {
            handle(socket, JSON.parse(data.toString()));
        } catch (error) {
            console.error(error);
            socket.send(JSON.stringify({ type: "error", text: "The server could not complete that. Try again." }));
        }
    });
});

// Clean up silent players: this is a disruption, never a forfeit
setInterval(() => {
    for (const [name, game] of Object.entries(games)) {
        if (!game.sides) { if (stale(name)) delete games[name]; }
        else if (game.sides.some((s) => s.name && stale(s.name))) {
            finish(game, null, [event(game, "Connection lost. Battle disrupted.")]);
        }
    }
}, 2000);

server.listen(process.env.PORT || 3000, function() {
    console.log("Listening on port 3000...");
});
