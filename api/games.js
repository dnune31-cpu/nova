import crypto from "node:crypto";
import { redis, getJSON, setJSON, getAuth } from "./_lib.js";
import { callClaude } from "./_neuron.js";

// Online chess rooms: one player creates a room code, the other joins it on another device.
// Both browsers check the room every couple of seconds. Moves are checked in the browser with chess.js;
// the server makes sure it's really your turn and keeps the list of moves.
const TTL = 6 * 3600;
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const key = c => `room:${c}`;
const clean = c => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);

// Chess clock: each player has 5 minutes for the whole game. Only the clock of the player whose turn it is runs; moving stops it
// and starts the other one. room.clock holds what each side has left (ms) and room.turnAt when the current turn began. A player
// whose clock reaches zero loses. It's checked whenever either browser asks about the room, so walking away still loses.
const GAME_MS = 5 * 60 * 1000, MOVE_GRACE = 1500; // (the grace covers the trip from the browser to the server)
const turnOf = room => (room.moves.length % 2 === 0 ? "w" : "b");
const startClock = room => { room.clock = { w: GAME_MS, b: GAME_MS }; room.turnAt = Date.now(); };
function clocks(room) { // what each side has left right now
  if (!room.clock) return null;
  const c = { ...room.clock };
  if (room.status === "playing" && room.turnAt) { const t = turnOf(room); c[t] = Math.max(0, c[t] - (Date.now() - room.turnAt)); }
  return c;
}
function clock(room) { // ends the game if the player to move has run out; true if it just did
  if (room.status !== "playing" || !room.clock || !room.turnAt) return false;
  const t = turnOf(room);
  if (room.clock[t] - (Date.now() - room.turnAt) > -MOVE_GRACE) return false;
  room.clock[t] = 0; room.status = "over"; room.result = { type: "time", winner: t === "w" ? "b" : "w" };
  return true;
}
function punch(room, color) { // the mover's clock stops (keeping what was left) and the other side's starts
  if (room.clock && room.turnAt) room.clock[color] = Math.max(0, room.clock[color] - (Date.now() - room.turnAt));
  room.turnAt = Date.now();
}

function view(room, email) {
  const color = room.white?.email === email ? "w" : room.black?.email === email ? "b" : null;
  return {
    code: room.code, color, moves: room.moves, status: room.status, result: room.result || null,
    white: room.white ? room.white.name : null, black: room.black ? room.black.name : null,
    rematch: room.rematch || [], game: room.game || 1, updated: room.updated,
    clock: clocks(room), // ms each side has left; the side to move is the one counting down
  };
}
async function save(room) { room.updated = Date.now(); await redis("SET", key(room.code), JSON.stringify(room), "EX", String(TTL)); }

/* ===== The Lineup: a two-player guessing game (rooms with kind "lineup"; chess rooms have no kind) =====
   Both players see the same lineup of 24 made-up people, drawn fresh for every game. Each secretly picks one. On your turn you ask
   one yes/no question about the other player's person ("Do they wear glasses?") and the server answers it truthfully, or you name
   the person you think it is. A right guess wins. A wrong guess costs you your next turn. */
const A_SIZE = 24;
// what a question can be about. (Skin tone and shirt colour are only there for variety: they are never asked about.)
const A_TRAITS = { hair: ["black", "brown", "blond", "red", "grey"], style: ["short", "long", "curly"], glasses: [true, false], hat: [true, false], beard: [true, false], eyes: ["brown", "blue", "green"], earrings: [true, false] };
const A_NAMES = ["Ada", "Ben", "Cleo", "Dev", "Elio", "Fern", "Gus", "Hana", "Ivo", "Jade", "Kai", "Lena", "Milo", "Nia", "Omar", "Pia", "Quinn", "Rosa", "Sami", "Tess", "Uma", "Vik", "Wren", "Xavi", "Yara", "Zeke",
  "Aria", "Bo", "Cy", "Dot", "Ezra", "Flo", "Gia", "Hugo", "Ines", "Jax", "Kit", "Lux", "Mae", "Noor", "Otis", "Remy", "Suki", "Theo"];
function makeLineup() {
  const pick = a => a[crypto.randomInt(a.length)], seen = new Set(), names = [...A_NAMES], out = [];
  while (out.length < A_SIZE) {
    const a = {}; for (const [k, vals] of Object.entries(A_TRAITS)) a[k] = pick(vals);
    const sig = JSON.stringify(a); if (seen.has(sig)) continue; // no two people look the same
    seen.add(sig);
    out.push({ name: names.splice(crypto.randomInt(names.length), 1)[0], ...a, skin: crypto.randomInt(5), shirt: crypto.randomInt(6) });
  }
  return out;
}
const aSeat = (room, email) => room.p.findIndex(x => x && x.email === email);
function aView(room, email, cheat) {
  const me = aSeat(room, email), over = room.status === "over";
  return {
    kind: "lineup", code: room.code, status: room.status, me, game: room.game || 1, updated: room.updated,
    players: room.p.map(x => (x ? x.name : null)), board: room.board,
    picked: room.secret.map(x => x !== null), mine: me >= 0 ? room.secret[me] : null,
    theirs: over && me >= 0 ? room.secret[1 - me] : null, // the other player's person is only shown once the game is over
    ...(cheat && me >= 0 && !over && room.secret[1 - me] !== null ? { peek: room.secret[1 - me] } : {}), // ...unless the admin has cheats switched on
    turn: room.turn, log: room.log, winner: room.winner ?? null, result: room.result || null, rematch: room.rematch || [],
  };
}
function aPass(room) { // hand the turn over; a player who guessed wrong sits one turn out
  const next = 1 - room.turn;
  if (room.skip[next]) { room.skip[next] = false; room.log.push({ by: next, skipped: true }); } else room.turn = next;
}
async function lineup(req, res, me) {
  const { action } = req.body || {};
  if (action === "create") {
    let code = "";
    for (let tries = 0; tries < 8; tries++) { code = Array.from(crypto.randomBytes(5), b => LETTERS[b % LETTERS.length]).join(""); if (!(await getJSON(key(code)))) break; }
    const room = { kind: "lineup", code, p: [me, null], board: makeLineup(), secret: [null, null], status: "waiting", turn: 0, log: [], skip: [false, false], game: 1, rematch: [] };
    await save(room);
    return res.status(200).json({ room: aView(room, me.email, me.cheat) });
  }
  const room = await getJSON(key(clean(req.body?.code)));
  if (!room || room.kind !== "lineup") return res.status(404).json({ error: "No room with that code. Check it and try again." });
  let i = aSeat(room, me.email);
  const reply = (status, extra = {}) => res.status(status).json({ ...extra, room: aView(room, me.email, me.cheat) });
  if (action === "join") {
    if (i < 0) {
      if (room.p[0] && room.p[1]) return res.status(409).json({ error: "That room is already full." });
      room.p[room.p[0] ? 1 : 0] = me; room.status = "picking";
      await save(room);
    }
    return reply(200);
  }
  if (i < 0) return res.status(403).json({ error: "You're not in this room." });
  if (action === "pick") {
    if (room.status !== "picking") return reply(400, { error: "You can't change your pick now." });
    const k = Number(req.body.index);
    if (!Number.isInteger(k) || k < 0 || k >= room.board.length) return reply(400, { error: "Pick one of the people." });
    room.secret[i] = k;
    if (room.secret[0] !== null && room.secret[1] !== null) { room.status = "playing"; room.turn = crypto.randomInt(2); }
    await save(room);
    return reply(200);
  }
  if (action === "ask" || action === "guess") {
    if (room.status !== "playing") return reply(400, { error: "The game isn't going right now." });
    if (room.turn !== i) return reply(400, { error: "It's not your turn." });
    const theirs = room.board[room.secret[1 - i]];
    if (action === "ask") {
      const trait = String(req.body.trait || ""), vals = A_TRAITS[trait];
      const value = vals && vals.find(v => String(v) === String(req.body.value));
      if (!vals || value === undefined) return reply(400, { error: "Pick a question from the list." });
      room.log.push({ by: i, trait, value, yes: theirs[trait] === value });
      aPass(room);
    } else {
      const k = Number(req.body.index);
      if (!Number.isInteger(k) || k < 0 || k >= room.board.length) return reply(400, { error: "Pick one of the people." });
      const right = k === room.secret[1 - i];
      room.log.push({ by: i, guess: k, right });
      if (right) { room.status = "over"; room.winner = i; room.result = "guess"; }
      else { room.skip[i] = true; aPass(room); } // wrong: the other player gets two turns in a row
    }
    await save(room);
    return reply(200);
  }
  if (action === "resign") {
    if (room.status === "playing" || room.status === "picking") { room.status = "over"; room.winner = 1 - i; room.result = "resign"; await save(room); }
    return reply(200);
  }
  if (action === "rematch") {
    if (room.status !== "over") return reply(400, { error: "Finish this game first." });
    room.rematch = [...new Set([...(room.rematch || []), i])];
    if (room.rematch.length === 2) Object.assign(room, { board: makeLineup(), secret: [null, null], status: "picking", turn: 0, log: [], skip: [false, false], winner: null, result: null, rematch: [], game: (room.game || 1) + 1 });
    await save(room);
    return reply(200);
  }
  return res.status(400).json({ error: "Unknown action" });
}

/* ===== Simple two-player board games (rooms with kind "tb"): checkers, four in a row, five in a row, dots and boxes, mancala, backgammon =====
   Like chess, the rules are checked in the browser. The server keeps the board, makes sure it's really your turn and that nobody
   skips ahead (seq), and records who won. Seat 0 moves first; a rematch swaps the seats. */
const TB_TYPES = ["checkers", "four", "gomoku", "dots", "mancala", "backgammon"];
const seatOf = (room, email) => room.p.findIndex(x => x && x.email === email);
const newCode = async () => { let code = ""; for (let t = 0; t < 8; t++) { code = Array.from(crypto.randomBytes(5), b => LETTERS[b % LETTERS.length]).join(""); if (!(await getJSON(key(code)))) break; } return code; };
const tbView = (room, email) => ({
  kind: "tb", type: room.type, code: room.code, me: seatOf(room, email), players: room.p.map(x => (x ? x.name : null)), state: room.state, turn: room.turn, seq: room.seq,
  status: room.status, result: room.result || null, rematch: room.rematch || [], game: room.game, updated: room.updated,
});
async function turnBased(req, res, me) {
  const { action } = req.body || {};
  if (action === "create") {
    const type = String(req.body.type || "");
    if (!TB_TYPES.includes(type)) return res.status(400).json({ error: "Unknown game" });
    const room = { kind: "tb", type, code: await newCode(), p: [me, null], state: null, turn: 0, seq: 0, status: "waiting", result: null, rematch: [], game: 1 };
    await save(room);
    return res.status(200).json({ room: tbView(room, me.email) });
  }
  const room = await getJSON(key(clean(req.body?.code)));
  if (!room || room.kind !== "tb" || (req.body.type && room.type !== req.body.type)) return res.status(404).json({ error: "No room with that code. Check it and try again." });
  let i = seatOf(room, me.email);
  const reply = (status, extra = {}) => res.status(status).json({ ...extra, room: tbView(room, me.email) });
  if (action === "join") {
    if (i < 0) {
      if (room.p[0] && room.p[1]) return res.status(409).json({ error: "That room is already full." });
      room.p[room.p[0] ? 1 : 0] = me; room.status = "playing";
      await save(room);
    }
    return reply(200);
  }
  if (i < 0) return res.status(403).json({ error: "You're not in this room." });
  if (action === "move") {
    if (room.status !== "playing") return reply(400, { error: "The game isn't going right now." });
    if (room.turn !== i) return reply(400, { error: "It's not your turn." });
    if (req.body.seq !== room.seq) return reply(409, { error: "Out of sync" });
    const st = req.body.state, next = req.body.turn === 1 ? 1 : 0;
    if (!st || typeof st !== "object" || JSON.stringify(st).length > 8000) return reply(400, { error: "Bad move" });
    room.state = st; room.turn = next; room.seq++;
    const end = req.body.end;
    if (end && typeof end === "object") { room.status = "over"; room.result = { winner: end.winner === 0 || end.winner === 1 ? end.winner : null }; }
    await save(room);
    return reply(200);
  }
  if (action === "resign") {
    if (room.status === "playing") { room.status = "over"; room.result = { winner: 1 - i, resign: true }; await save(room); }
    return reply(200);
  }
  if (action === "rematch") {
    room.rematch = [...new Set([...(room.rematch || []), i])];
    if (room.rematch.length === 2 && room.p[0] && room.p[1]) {
      room.p.reverse(); room.state = null; room.turn = 0; room.seq = 0; room.status = "playing"; room.result = null; room.rematch = []; room.game++;
    }
    await save(room);
    return reply(200);
  }
  return res.status(400).json({ error: "Unknown action" });
}

/* ===== Games that use the AI: Trivia Duel and 20 Questions =====
   Each player can make a limited number of AI game requests per day, so a game left running can't run up a bill. */
const AI_DAILY = 300;
const day = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
async function aiAllowed(email) {
  const k = `gai:${email}:${day()}`, n = await redis("INCR", k);
  if (n === 1) await redis("EXPIRE", k, String(2 * 86400));
  return n <= AI_DAILY;
}
const TOO_MANY = "That's a lot of games for one day. The AI games open again tomorrow.";
function parseJSON(text) { const a = text.indexOf("{"), b = text.indexOf("["), i = a < 0 ? b : b < 0 ? a : Math.min(a, b); const j = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]")); return JSON.parse(text.slice(i, j + 1)); }

// Trivia Duel (rooms with kind "trivia"): the AI writes 8 questions on a topic; both players answer all of them at their own pace.
const T_COUNT = 8;
async function writeQuestions(topic, avoid = []) {
  const text = await callClaude("haiku", "You write trivia quizzes for high school students. Reply with JSON only.",
    `Write ${T_COUNT} multiple-choice trivia questions about: "${topic}".\nMix easy, medium and hard. Each has exactly 4 short answer choices and exactly one is right. Facts must be correct and unambiguous. Put the right answer in a random position.` +
    (avoid.length ? `\nDo not repeat these earlier questions: ${avoid.join(" | ")}` : "") +
    `\nReply with only a JSON array like [{"q":"question","c":["choice","choice","choice","choice"],"a":0}] where "a" is the position (0 to 3) of the right answer.`, 1800);
  const list = parseJSON(text);
  const qs = (Array.isArray(list) ? list : []).filter(x => x && typeof x.q === "string" && Array.isArray(x.c) && x.c.length === 4 && [0, 1, 2, 3].includes(x.a))
    .slice(0, T_COUNT).map(x => ({ q: x.q.slice(0, 300), c: x.c.map(c => String(c).slice(0, 120)), a: x.a }));
  if (qs.length < 4) throw new Error("The AI couldn't write questions for that topic. Try another one.");
  return qs;
}
function trView(room, email) {
  const me = seatOf(room, email), n = room.q.length, done = me >= 0 ? room.ans[me].length : 0, over = room.status === "over";
  return {
    kind: "trivia", code: room.code, me, players: room.p.map(x => (x ? x.name : null)), topic: room.topic, status: room.status, total: n, game: room.game, rematch: room.rematch || [], updated: room.updated,
    progress: room.ans.map(a => a.length), score: room.ans.map(a => a.filter((c, k) => c === room.q[k].a).length),
    // you see the right answers only for questions you have already answered (all of them once the game is over)
    q: room.status === "waiting" ? [] : room.q.slice(0, over ? n : Math.min(n, done + 1)).map((x, k) => (k < done || over ? { q: x.q, c: x.c, a: x.a, mine: room.ans[me]?.[k] ?? null, theirs: over ? room.ans[1 - me]?.[k] ?? null : undefined } : { q: x.q, c: x.c })),
  };
}
async function trivia(req, res, me) {
  const { action } = req.body || {};
  if (action === "create") {
    const topic = String(req.body.topic || "").replace(/\s+/g, " ").trim().slice(0, 80) || "General knowledge";
    if (!(await aiAllowed(me.email))) return res.status(429).json({ error: TOO_MANY });
    const room = { kind: "trivia", code: await newCode(), p: [me, null], topic, q: await writeQuestions(topic), ans: [[], []], status: "waiting", rematch: [], game: 1 };
    await save(room);
    return res.status(200).json({ room: trView(room, me.email) });
  }
  const room = await getJSON(key(clean(req.body?.code)));
  if (!room || room.kind !== "trivia") return res.status(404).json({ error: "No room with that code. Check it and try again." });
  let i = seatOf(room, me.email);
  const reply = (status, extra = {}) => res.status(status).json({ ...extra, room: trView(room, me.email) });
  if (action === "join") {
    if (i < 0) {
      if (room.p[0] && room.p[1]) return res.status(409).json({ error: "That room is already full." });
      room.p[room.p[0] ? 1 : 0] = me; room.status = "playing";
      await save(room);
    }
    return reply(200);
  }
  if (i < 0) return res.status(403).json({ error: "You're not in this room." });
  if (action === "answer") {
    if (room.status !== "playing") return reply(400, { error: "The game isn't going right now." });
    const k = room.ans[i].length, c = Number(req.body.choice);
    if (k >= room.q.length || req.body.index !== k || ![0, 1, 2, 3].includes(c)) return reply(409, { error: "Out of sync" });
    // re-read just before saving so two answers sent at the same moment don't overwrite each other
    const fresh = (await getJSON(key(room.code))) || room;
    fresh.ans[i][k] = c;
    if (fresh.ans.every(a => a.length >= fresh.q.length)) fresh.status = "over";
    await save(fresh);
    return res.status(200).json({ room: trView(fresh, me.email) });
  }
  if (action === "rematch") {
    room.rematch = [...new Set([...(room.rematch || []), i])];
    if (room.rematch.length === 2 && room.status === "over") {
      if (!(await aiAllowed(me.email))) return reply(429, { error: TOO_MANY });
      const topic = String(req.body.topic || "").replace(/\s+/g, " ").trim().slice(0, 80) || room.topic;
      room.q = await writeQuestions(topic, topic === room.topic ? room.q.map(x => x.q) : []); room.topic = topic;
      room.ans = [[], []]; room.status = "playing"; room.rematch = []; room.game++;
    }
    await save(room);
    return reply(200);
  }
  return res.status(400).json({ error: "Unknown action" });
}

// 20 Questions, against the AI. Either the AI thinks of something and you ask (mode "ask"), or you think of something and it asks (mode "guess").
const TQ_MAX = 20;
const TQ_THINGS = ["a bicycle", "a lighthouse", "a piano", "an octopus", "a volcano", "a toothbrush", "the Moon", "a giraffe", "a backpack", "a rainbow", "a submarine", "a cactus", "a microwave", "a penguin", "a library", "a skateboard", "an umbrella",
  "a telescope", "a snowman", "a honeybee", "a pizza", "a compass", "a waterfall", "a violin", "a kangaroo", "a calculator", "a hot air balloon", "an iceberg", "a traffic light", "a dolphin", "a pencil", "a castle", "a mirror", "a tornado", "a chess board",
  "a campfire", "an elephant", "a wristwatch", "a trampoline", "a pineapple", "a spider web", "a rocket", "an owl", "a pillow", "a bridge", "a globe", "a candle", "a shark", "a soccer ball", "a refrigerator", "a butterfly", "a guitar", "a mountain", "a key",
  "a popcorn machine", "a turtle", "a satellite", "a sandwich", "a ladder", "a hammock", "a parachute", "a magnet", "an elevator", "a hedgehog", "a wind turbine", "a coral reef", "a passport", "a drum", "a fire truck", "a kite"];
const tqKey = email => `tq:${email}`;
const tqView = g => (g ? { mode: g.mode, log: g.log, pending: g.pending || null, left: TQ_MAX - g.log.length, done: !!g.done, won: !!g.won, secret: g.done && g.mode === "ask" ? g.secret : undefined } : null);
async function twenty(req, res, me) {
  const { action } = req.body || {}, k = tqKey(me.email);
  let g = await getJSON(k);
  const out = async () => { await setJSON(k, g, "EX", "7200"); return res.status(200).json({ game: tqView(g) }); };
  if (action === "get") return res.status(200).json({ game: tqView(g) });
  if (!(await aiAllowed(me.email))) return res.status(429).json({ error: TOO_MANY });
  const nextQuestion = async () => {
    const said = g.log.map((e, n) => `${n + 1}. ${e.q} — ${e.a}`).join("\n");
    const q = await callClaude("haiku", "You are playing 20 Questions. The player is thinking of an object, animal, place, food or other thing, and you find out what it is by asking yes/no questions. Ask smart questions that narrow it down fast. When you're fairly sure, guess with a question like \"Is it a bicycle?\". Reply with only your next question, nothing else.",
      (said ? `So far:\n${said}\n\n` : "") + `Ask question ${g.log.length + 1} of ${TQ_MAX}.` + (g.log.length >= TQ_MAX - 3 ? " You are almost out of questions, so make a specific guess." : ""), 80);
    g.pending = q.trim().split("\n")[0].slice(0, 200);
  };
  if (action === "start") {
    const mode = req.body.mode === "guess" ? "guess" : "ask";
    g = { mode, log: [], done: false, won: false };
    if (mode === "ask") g.secret = TQ_THINGS[crypto.randomInt(TQ_THINGS.length)]; else await nextQuestion();
    return out();
  }
  if (!g || g.done) return res.status(400).json({ error: "Start a new game first.", game: tqView(g) });
  if (action === "giveup") { g.done = true; g.won = g.mode === "guess"; g.pending = null; return out(); } // in "guess" mode giving up means the AI couldn't get it, so you win
  if (action === "ask" && g.mode === "ask") {
    const q = String(req.body.text || "").replace(/\s+/g, " ").trim().slice(0, 160);
    if (!q) return res.status(400).json({ error: "Type a question first." });
    const text = await callClaude("haiku", `You are playing 20 Questions. The secret thing is: ${g.secret}. The player asks yes/no questions or tries to guess it. Never reveal the secret or give hints beyond the answer.\nReply with JSON only: {"answer":"Yes" | "No" | "Sort of" | "Ask a yes or no question","correct":true or false}\n"correct" is true only if the player has named the secret thing (or an obvious synonym for it).`, `The player says: "${q}"`, 60);
    let r = {}; try { r = parseJSON(text); } catch {}
    const a = r.correct === true ? "Yes, you got it!" : ["Yes", "No", "Sort of", "Ask a yes or no question"].includes(r.answer) ? r.answer : "Sort of";
    if (a === "Ask a yes or no question") return res.status(200).json({ game: tqView(g), note: "Ask something that can be answered with yes or no." });
    g.log.push({ q, a });
    if (r.correct === true) { g.done = true; g.won = true; } else if (g.log.length >= TQ_MAX) g.done = true;
    return out();
  }
  if (action === "reply" && g.mode === "guess" && g.pending) {
    const a = { yes: "Yes", no: "No", sort: "Sort of", unsure: "Not sure", correct: "Yes, that's it!" }[req.body.answer];
    if (!a) return res.status(400).json({ error: "Pick an answer." });
    g.log.push({ q: g.pending, a }); g.pending = null;
    if (req.body.answer === "correct") { g.done = true; g.won = false; }       // the AI got it
    else if (g.log.length >= TQ_MAX) { g.done = true; g.won = true; }             // you stumped it
    else await nextQuestion();
    return out();
  }
  return res.status(400).json({ error: "Unknown action" });
}

/* ===== High scores for the one-player games ===== Each board keeps every player's best. "low" boards are times, where less is better. */
const BOARDS = { typing: { max: 260 }, snake: { max: 400 }, mines: { max: 5999, low: true }, sudoku: { max: 35999, low: true } };
async function scores(req, res, me) {
  const b = BOARDS[req.body?.board];
  if (!b) return res.status(400).json({ error: "Unknown board" });
  const k = `lb:${req.body.board}`;
  if (req.body.action === "submit") {
    const sc = Math.round(Number(req.body.score));
    if (!(sc > 0 && sc <= b.max)) return res.status(400).json({ error: "Bad score" });
    const old = JSON.parse((await redis("HGET", k, me.email)) || "null");
    if (!old || (b.low ? sc < old.s : sc > old.s)) await redis("HSET", k, me.email, JSON.stringify({ n: me.name, s: sc }));
  }
  const all = (await redis("HGETALL", k)) || [], rows = [];
  for (let i = 0; i + 1 < all.length; i += 2) { try { const v = JSON.parse(all[i + 1]); rows.push({ name: v.n, score: v.s, you: all[i] === me.email }); } catch {} }
  rows.sort((x, y) => (b.low ? x.score - y.score : y.score - x.score));
  return res.status(200).json({ top: rows.slice(0, 10), mine: rows.find(r => r.you)?.score ?? null });
}

export default async function handler(req, res) {
  try {
    const auth = await getAuth(req);
    if (!auth) return res.status(401).json({ error: "Please log in again." });
    const me = { email: auth.user.email, name: String(auth.user.name || "Player").slice(0, 30) };
    Object.defineProperty(me, "cheat", { value: !!(auth.user.admin && auth.user.cheats), enumerable: false }); // not saved into rooms

    if (req.method === "GET") {
      const room = await getJSON(key(clean(req.query?.code)));
      if (!room) return res.status(404).json({ error: "That room doesn't exist anymore." });
      if (room.kind === "lineup") return res.status(200).json({ room: aView(room, me.email, me.cheat) });
      if (room.kind === "tb") return res.status(200).json({ room: tbView(room, me.email) });
      if (room.kind === "trivia") return res.status(200).json({ room: trView(room, me.email) });
      if (clock(room)) await save(room);
      return res.status(200).json({ room: view(room, me.email) });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "Not allowed" });
    const { action } = req.body || {};
    if (req.body?.game === "lineup") return await lineup(req, res, me);
    if (req.body?.game === "tb") return await turnBased(req, res, me);
    if (req.body?.game === "trivia") return await trivia(req, res, me);
    if (req.body?.game === "twenty") return await twenty(req, res, me);
    if (req.body?.game === "scores") return await scores(req, res, me);

    if (action === "create") {
      let code = "";
      for (let tries = 0; tries < 8; tries++) {
        code = Array.from(crypto.randomBytes(5), b => LETTERS[b % LETTERS.length]).join("");
        if (!(await getJSON(key(code)))) break;
      }
      const room = { code, white: me, black: null, moves: [], status: "waiting", game: 1 };
      await save(room);
      return res.status(200).json({ room: view(room, me.email) });
    }

    const code = clean(req.body?.code);
    const room = await getJSON(key(code));
    if (!room || room.kind) return res.status(404).json({ error: "No room with that code. Check it and try again." });
    const color = room.white?.email === me.email ? "w" : room.black?.email === me.email ? "b" : null;
    if (clock(room)) { await save(room); if (action === "move") return res.status(400).json({ error: "Out of time.", room: view(room, me.email) }); }

    if (action === "join") {
      if (!color) {
        if (room.white && room.black) return res.status(409).json({ error: "That room is already full." });
        if (!room.black) room.black = me; else room.white = me;
        room.status = "playing"; startClock(room);
        await save(room);
      }
      return res.status(200).json({ room: view(room, me.email) });
    }
    if (!color) return res.status(403).json({ error: "You're not in this room." });

    if (action === "move") {
      if (room.status !== "playing") return res.status(400).json({ error: "The game isn't going right now." });
      const turn = room.moves.length % 2 === 0 ? "w" : "b";
      if (turn !== color) return res.status(400).json({ error: "It's not your turn." });
      if (req.body.ply !== room.moves.length) return res.status(409).json({ error: "Out of sync", room: view(room, me.email) });
      const from = String(req.body.from || ""), to = String(req.body.to || ""), promo = String(req.body.promotion || "");
      if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to) || !/^[qrbn]?$/.test(promo)) return res.status(400).json({ error: "Bad move" });
      punch(room, color); room.moves.push(from + to + promo);
      const end = req.body.end; // the mover's browser reports checkmate or a draw
      if (end && ["checkmate", "draw", "stalemate"].includes(end.type)) {
        room.status = "over";
        room.result = end.type === "checkmate" ? { type: "checkmate", winner: color } : { type: end.type };
      }
      await save(room);
      return res.status(200).json({ room: view(room, me.email) });
    }
    if (action === "resign") {
      if (room.status === "playing") { room.status = "over"; room.result = { type: "resign", winner: color === "w" ? "b" : "w" }; await save(room); }
      return res.status(200).json({ room: view(room, me.email) });
    }
    if (action === "rematch") {
      room.rematch = [...new Set([...(room.rematch || []), color])];
      if (room.rematch.length === 2 && room.white && room.black) { // both said yes: swap colors and start over
        [room.white, room.black] = [room.black, room.white];
        room.moves = []; room.status = "playing"; room.result = null; room.rematch = []; startClock(room); room.game = (room.game || 1) + 1;
      }
      await save(room);
      return res.status(200).json({ room: view(room, me.email) });
    }
    return res.status(400).json({ error: "Unknown action" });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message || "Something went wrong" });
  }
}
