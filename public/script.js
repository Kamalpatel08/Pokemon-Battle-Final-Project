const $ = (id) => document.getElementById(id);
let websocket, token, account, board, data, battle;
let screen = "login", page = "menu", lastHeard = 0, busy = false, armed = 0, waitingLogout = null;
let queue = Promise.resolve(), audio;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------- Connection ----------
function connect() {
    websocket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host);
    websocket.onopen = () => { lastHeard = Date.now(); if (token) post({ type: "resume", token }); };
    websocket.onmessage = (event) => { lastHeard = Date.now(); receive(JSON.parse(event.data)); };
    websocket.onclose = lost;
}
function lost() {
    websocket.onclose = websocket.onmessage = null;
    websocket.close();
    if (token) note("Connection lost. Trying to reconnect...");
    setTimeout(connect, 2000);
}
const online = () => websocket.readyState === WebSocket.OPEN && Date.now() - lastHeard < 8000;
function post(msg) {
    if (websocket.readyState === WebSocket.OPEN) websocket.send(JSON.stringify(msg));
    else note("No connection to the server. Please try again.");
}
// Heartbeat: notices a dropped Wi-Fi connection
setInterval(() => {
    if (websocket.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastHeard > 12000) lost();
    else if (token) post({ type: "ping" });
    else lastHeard = Date.now();
}, 3000);

function receive(msg) {
    if (msg.account) account = msg.account;
    if (msg.board) board = msg.board;
    if (msg.type === "error") note(msg.text);
    if (msg.type === "login") {
        token = msg.token;
        data = msg.data;
        remember(account.name);
        $("password").value = $("newPassword").value = "";
        note("");
        openPage("menu");
    }
    if (msg.type === "account") {
        if (msg.note) { note(msg.note); beep(880); }
        if (screen === "page") openPage(page, false);
    }
    if (msg.type === "resumed") {
        note("Reconnected.");
        if (!msg.inGame && (screen === "battle" || page === "lobby")) {
            openPage("menu");
            note("The battle was disrupted: no win, loss or coins.");
        }
    }
    if (msg.type === "room") $("code").textContent = "Room code: " + msg.code + " (waiting for opponent...)";
    if (msg.type === "battle") queue = queue.then(() => play(msg));
    if (msg.type === "bye" || msg.type === "kicked") {
        clearTimeout(waitingLogout);
        token = account = battle = null;
        show("login");
        loadRemembered();
        note(msg.type === "bye" ? "Logged out. Progress saved." : "Please log in again.");
    }
}

// ---------- Screens ----------
function note(text) { $("message").textContent = text; }
function show(name) {
    screen = name;
    for (const id of ["login", "create", "page", "battle"]) $(id).hidden = id !== name;
    $("menuButton").hidden = $("logoutButton").hidden = name === "login" || name === "create";
}
const button = (label, code, off) => `<button onclick="${code}" ${off ? "disabled" : ""}>${label}</button>`;
const card = (img, body) => `<div class="card"><img src="images/${img}.png" alt="">${body}</div>`;

function openPage(name, fetchNew = true) {
    page = name;
    show("page");
    const a = account;
    let html = "";
    if (name === "menu") {
        html = `<div class="cards">${card(a.starter, `<b>${a.name}</b><br>Coins: ${a.coins}<br>Wins: ${a.wins}`)}</div>
          <div class="menu">${button("Computer Battle", "post({type:'cpu'})")}${button("Live PvP Battle", "openPage('lobby')")}
          ${["leaderboards", "account", "inventory", "store"].map((p) => button(p[0].toUpperCase() + p.slice(1), `openPage('${p}')`)).join("")}</div>
          <p>How to play: pick a move, switch or item each turn. Water beats Fire, Fire beats Grass, Grass beats Water.</p>`;
    } else if (name === "lobby") {
        html = `<h2>Live PvP Battle</h2>${button("Create Room", "post({type:'create'})")}<p id="code"></p>
          <label>Room code <input id="joinCode" maxlength="6"></label>${button("Join Room", "post({type:'join',code:$('joinCode').value})")}`;
    } else if (name === "inventory") {
        html = "<h2>Your Pokémon (team of 1-3)</h2><div class='cards'>" + a.owned.map((id) => {
            const m = data.mons[id], on = a.team.includes(id);
            return card(id, `<b>${id}</b>${id === a.starter ? " (starter)" : ""}<br>${m.type}, HP ${m.hp}, Speed ${m.speed}<br>` +
                button(on ? "In team ✓" : "Add to team", `toggleTeam('${id}')`, id === a.starter || (!on && a.team.length === 3)));
        }).join("") + "</div><h2>Items</h2><div class='cards'>" + Object.entries(data.items).map(([id, item]) =>
            card(item.image, `<b>${item.name}</b> x${a.items[id]}<br>${item.text}`)).join("") + "</div>";
    } else if (name === "store") {
        const buy = (id, price, owned) => button(owned ? "Owned" : `Buy (${price})`, `post({type:'buy',id:'${id}'})`, owned);
        html = `<h2>Store</h2><p>Coins: ${a.coins}</p><div class="cards">` +
            Object.entries(data.items).map(([id, item]) => card(item.image, `<b>${item.name}</b><br>${item.text}<br>${buy(id, item.price)}`)).join("") +
            Object.entries(data.mons).map(([id, m]) => card(id, `<b>${id}</b><br>${m.type} Pokémon<br>${buy(id, m.price, a.owned.includes(id))}`)).join("") + "</div>";
    } else if (name === "account") {
        const total = a.wins + a.losses;
        html = `<h2>Account Details</h2><p>Username: ${a.name}<br>Starter: ${a.starter}<br>Wins: ${a.wins}<br>Losses: ${a.losses}<br>
          Win rate: ${total ? Math.round(100 * a.wins / total) : 0}%<br>Rank: ${a.rank}<br>Coins: ${a.coins}<br>
          Pokémon owned: ${a.owned.length}<br>Team: ${a.team.join(", ")}</p>`;
    } else {
        html = "<h2>Leaderboard (Computer + PvP wins)</h2><table><tr><th>Rank</th><th>Username</th><th>Wins</th></tr>" +
            board.map(([user, wins], i) => `<tr class="${user === a.name ? "me" : ""}"><td>${i + 1}</td><td>${user}</td><td>${wins}</td></tr>`).join("") + "</table>";
    }
    $("page").innerHTML = html;
    if (fetchNew && name !== "lobby") post({ type: "refresh" });
}

// ---------- Login, logout and menu ----------
function loadRemembered() {
    const saved = localStorage.getItem("username");
    $("username").value = saved || "";
    $("remember").checked = saved !== null;
    $("password").value = "";
}
function remember(name) {
    if ($("remember").checked) localStorage.setItem("username", name);
    else localStorage.removeItem("username");
}
$("remember").onchange = () => remember($("username").value);
function signIn(type) {
    const starter = document.querySelector("[name=starter]:checked")?.value;
    const [name, password] = type === "login" ? ["username", "password"] : ["newName", "newPassword"];
    post({ type, starter, name: $(name).value.trim(), password: $(password).value });
}
const inPvp = () => screen === "battle" && battle && battle.over === null && battle.sides[1 - battle.me].name !== "Computer";
// Two presses to confirm (a popup would pause the heartbeat)
function sure() {
    if (!inPvp() || Date.now() - armed < 4000) return true;
    armed = Date.now();
    note("Press again to forfeit this battle.");
    return false;
}
function mainMenu() {
    if (!online()) {
        battle = null;
        openPage("menu", false);
        return note("You are offline. No forfeit was sent.");
    }
    if (!sure()) return;
    post({ type: "quit" });
    battle = null;
    note("");
    openPage("menu", false);
}
function logout() {
    if (!online()) return note("Logout failed: no connection. You are still logged in, try again.");
    if (!sure()) return;
    post({ type: "logout" });
    waitingLogout = setTimeout(() => note("Logout failed: the server did not answer. Try again."), 5000);
}
function forfeit() {
    if (!online()) return note("Offline: the forfeit could not be sent.");
    if (sure()) post({ type: "quit" });
}
function toggleTeam(id) {
    const team = account.team.includes(id) ? account.team.filter((t) => t !== id) : [...account.team, id];
    post({ type: "team", team });
}

// ---------- Battle ----------
function draw(view) {
    view.forEach(([active, hps], side) => {
        const box = $(side === battle.me ? "mine" : "theirs");
        const mon = battle.sides[side].mons[active], info = data.mons[mon.id], hp = hps[active];
        const img = box.querySelector("img"), fill = box.querySelector(".bar div");
        img.src = `images/${mon.id}.png`;
        img.className = hp ? "" : "fainted";
        box.querySelector("p").textContent = `${battle.sides[side].name}: ${mon.id} (${info.type}) HP ${hp}/${info.hp}`;
        const percent = 100 * hp / info.hp;
        fill.style.width = percent + "%";
        fill.style.background = percent > 50 ? "#2e9e4f" : percent > 20 ? "#e0a800" : "#c62828";
    });
}
async function play(msg) {
    if (screen !== "battle") {
        if (msg.over !== null) return; // already left this battle
        show("battle");
        $("log").innerHTML = "";
        note("");
    }
    battle = msg;
    busy = true;
    controls();
    for (const e of msg.events) {
        const line = document.createElement("div");
        line.textContent = e.text;
        $("log").prepend(line);
        draw(e.view);
        if (e.anim) {
            const img = $(e.side === msg.me ? "mine" : "theirs").querySelector("img");
            void img.offsetWidth; // restarts the CSS animation
            img.classList.add(e.anim);
            beep({ attack: 300, hit: 150, faint: 90, heal: 700, slide: 500, flash: 1000 }[e.anim]);
        }
        await wait(700);
        if (battle !== msg) return; // the player left mid-animation
    }
    draw(msg.sides.map((s) => [s.active, s.mons.map((m) => m.hp)]));
    busy = false;
    controls();
    if (msg.over !== null && msg.over !== "disrupted") beep(msg.over === msg.me ? 1200 : 110);
}
function act(kind, i) {
    if (!online()) return note("No connection. Your action was not sent.");
    post({ type: "act", turn: battle.turn, kind, i });
}
function controls() {
    if (!battle) return;
    const side = battle.sides[battle.me], mon = side.mons[side.active];
    if (battle.over !== null) {
        $("status").textContent = battle.over === "disrupted" ? "Battle disrupted: no win, loss or coins."
            : battle.over === battle.me ? `Victory! You have ${account.coins} coins.` : "Defeat!";
        $("controls").innerHTML = button("Return to Main Menu", "mainMenu()");
        return;
    }
    const foe = battle.sides[1 - battle.me];
    const foeChoosing = !foe.mons[foe.active].hp;
    const mustSwitch = !mon.hp;
    const off = busy || battle.waiting || (foeChoosing && !mustSwitch);
    $("status").textContent = mustSwitch ? "Choose your next Pokémon." : battle.waiting || foeChoosing
        ? "Waiting for your opponent..." : `Turn ${battle.turn}: choose an action.`;
    let html = data.mons[mon.id].moves.map((name, i) => {
        const [type, power] = data.moves[name];
        return button(`${name}<br><small>${type} ${power} · PP ${mon.pp[i]}</small>`, `act('move',${i})`, off || mustSwitch || !mon.pp[i]);
    }).join("");
    if (mon.pp.every((p) => !p)) html += button("Struggle", "act('move',-1)", off || mustSwitch);
    side.mons.forEach((m, i) => {
        if (i !== side.active) html += button(`Switch: ${m.id} (${m.hp} HP)`, `act('switch',${i})`, off || !m.hp);
    });
    for (const [id, item] of Object.entries(data.items))
        html += button(`${item.name} x${account.items[id]}`, `act('item','${id}')`,
            off || mustSwitch || !account.items[id] || (id !== "xspeed" && mon.hp === data.mons[mon.id].hp));
    $("controls").innerHTML = html + button("Forfeit", "forfeit()");
}

// ---------- Sound (made with the browser, no audio files) ----------
const muted = () => localStorage.getItem("sound") === "off";
function beep(pitch) {
    if (muted() || !audio) return;
    const tone = audio.createOscillator(), volume = audio.createGain();
    tone.frequency.value = pitch;
    volume.gain.value = 0.05;
    tone.connect(volume).connect(audio.destination);
    tone.start();
    tone.stop(audio.currentTime + 0.15);
}
function toggleSound() {
    localStorage.setItem("sound", muted() ? "on" : "off");
    $("soundButton").textContent = muted() ? "Sound: Off" : "Sound: On";
}
document.addEventListener("click", (event) => {
    audio = audio || new AudioContext(); // only after a user action
    if (event.target.closest("button")) beep(440);
});

$("soundButton").textContent = muted() ? "Sound: Off" : "Sound: On";
loadRemembered();
show("login");
connect();
