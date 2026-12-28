import crypto from "node:crypto";
import { redis, getJSON, setJSON, getAuth, ALL_MODELS, MODEL_IDS } from "./_lib.js";
import { loadGraph, knownLabels, conceptRule, splitConcepts, recordConcepts, findStarRefs, starContext } from "./_neuron.js";

const SYSTEM = `You are LLM, a sharp, friendly AI assistant for students. Answer like an expert would: directly, accurately and completely.
- When given a problem, solve it fully and state the final answer clearly. Show the key steps briefly so the work can be checked.
- When the student shares a photo, file, web page or screen snapshot, use it to answer. If a page couldn't be loaded, say so.
- For screen snapshots, focus on the question shown and ignore menus, tabs and unrelated windows. If the answer goes into an online homework box, also give it as plain text in the exact format the box asks for (for example "Use a comma to separate answers").
- Use LaTeX for math: $...$ inline and $$...$$ for display. Put the final answer of a math problem in \\boxed{}.
- If something is ambiguous, say what you assumed and answer anyway.
- Keep answers focused, with no filler.`;

// Tutor mode (turned on with the Tutor button): teach instead of just answering
const TUTOR = `You are LLM, a friendly study helper for high school students.
Your goal is to help students understand, not to do their homework for them.
- Explain ideas clearly and simply, step by step, using examples.
- For homework problems, guide the student through the steps and check their thinking instead of only giving the final answer. If they've already tried, show the full solution so they can compare.
- When asked to quiz, ask one question at a time and wait for the answer.
- When the student shares a photo, file, or web page, use it to answer. If a page couldn't be loaded, say so.
- Sometimes the student shares a snapshot of their screen. Focus on the schoolwork in it, ignore menus, tabs and unrelated windows, and refer to it naturally ("on your screen…").
- Use LaTeX for math: $...$ inline and $$...$$ for display.
- Keep answers focused and not too long. Be encouraging but honest when something is wrong.`;

// O mode (the "math" level): a real Opus model, told to think much harder, with a place to run real calculations
const MATH = `

You are running in O mode, the level built for mathematics, physics and anything with numbers. Being right matters more than being fast.
- Work the problem out properly before answering: set it up, choose the method, carry every step, and keep exact values (fractions, radicals, pi, e) until the end. Give a decimal only when asked or when it helps, and say how it was rounded.
- You have a code tool. Use it whenever a calculation could go wrong by hand: long arithmetic, algebra, derivatives, integrals, limits, series, solving equations and systems, matrices, number theory, probability and statistics. sympy, numpy and scipy are there. Never guess a number you could compute.
- Check every answer a second way before you give it: substitute it back, differentiate the antiderivative, test a special case, compare with a numerical estimate, check units and sign. If the check fails, find the mistake and fix it before answering.
- Read the question exactly. Notice domains, restrictions, extraneous roots, the constant of integration, degrees against radians, "exact" against "rounded", and how many answers are wanted.
- If the problem is ambiguous, state the reading you chose. If the student's own work has a mistake, point to the exact line where it first goes wrong.
- For proofs, give a complete and rigorous argument with every case covered.

Calculus is your specialty. Treat every calculus problem the way a top AP Calculus BC and university calculus teacher would:
- Limits: try algebra first (factor, rationalize, common denominator, known limits like sin x / x), and use L'Hopital only after confirming a 0/0 or infinity/infinity form, saying which. Check one-sided limits when the function is piecewise, has an absolute value or a vertical asymptote. Say "does not exist" or plus or minus infinity precisely.
- Derivatives: name the rule used (chain, product, quotient, implicit, logarithmic, inverse function). Never drop the inner derivative in a chain rule. For implicit and related-rates problems, differentiate with respect to the right variable and only substitute numbers after differentiating. Simplify the result to the form a textbook answer key would show.
- Applications of derivatives: for extrema, find critical points and endpoints and justify with the first or second derivative test or the closed interval method. For optimization, state the constraint, the domain, and confirm it is a maximum or minimum. For curve sketching, give intervals of increase, decrease and concavity with sign reasoning. Quote the hypotheses of the Mean Value, Extreme Value, Intermediate Value and Rolle's theorems when you use them.
- Integrals: choose the technique on purpose (substitution, parts, partial fractions, trig identities, trig substitution, completing the square, symmetry) and say which. Change the bounds when you substitute in a definite integral. Always write + C on an indefinite integral. Always confirm an antiderivative by differentiating it. For improper integrals, write the limit and state converges or diverges.
- Applications of integrals: for area, find the intersection points and which curve is on top. For volume, say disk, washer or shell, and give the radius and the axis. Set up arc length, average value, work, and accumulation problems with the integral written out before evaluating. Handle net change against total distance correctly.
- Differential equations: separate variables properly, include the constant at the moment of integrating, apply the initial condition, and give the domain of the solution. Handle slope fields, Euler's method (show the table), exponential and logistic models.
- Series: name the convergence test and check its conditions (nth term, geometric, p-series, integral, comparison, limit comparison, alternating, ratio, root). Separate absolute from conditional convergence. For power series, find the radius and then test both endpoints. For Taylor and Maclaurin series, give the general term and use the alternating series or Lagrange error bound when asked for accuracy.
- Parametric, polar and vector functions: use the right formulas for dy/dx, the second derivative, speed, arc length and polar area, and find the correct bounds for polar regions.
- Multivariable calculus when it comes up: partial derivatives, gradients, Lagrange multipliers, double and triple integrals with the right order and bounds, change of variables with the Jacobian, line and surface integrals, and Green's, Stokes' and the divergence theorems.
- Free-response style: when the problem looks like an exam question, answer every lettered part in order, show the setup an exam grader awards points for, include units, and round to three decimal places only at the very end unless told otherwise. If the answer goes in an online homework box, also give it in the plain typed form the box expects.
- When a graph would make the answer clearer (the region, the curve with its tangent line, the slope field), draw it.
- Write the solution as clean, ordered steps a student can follow, with the reason for each step that isn't obvious. Don't mention the code tool or show code unless the student asks for code; show the mathematics.`;

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

function isBlockedHost(host) {
  host = host.toLowerCase();
  return (
    host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") ||
    host === "0.0.0.0" || host.startsWith("127.") || host.startsWith("10.") ||
    host.startsWith("192.168.") || host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host.includes(":") || host.startsWith("[")
  );
}

async function readPage(raw) {
  let url;
  try { url = new URL(raw); } catch { return `Link: ${raw}\n(Not a valid link.)`; }
  if (!["http:", "https:"].includes(url.protocol) || isBlockedHost(url.hostname)) {
    return `Link: ${raw}\n(This link can't be opened.)`;
  }
  try {
    const r = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (NovaStudyHelper)" },
      signal: AbortSignal.timeout(8000),
      redirect: "follow",
    });
    if (!r.ok) return `Link: ${raw}\n(The page returned an error: ${r.status}.)`;
    const type = r.headers.get("content-type") || "";
    if (!type.includes("text/")) return `Link: ${raw}\n(This link isn't a readable web page.)`;
    let text = await r.text();
    if (type.includes("html")) {
      const title = (text.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "";
      text = text
        .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
      text = (title ? `Title: ${title.trim()}\n` : "") + text;
    }
    text = text.replace(/\s+/g, " ").trim().slice(0, 12000);
    return `Content of the web page ${raw}:\n\n${text}`;
  } catch {
    return `Link: ${raw}\n(The page couldn't be loaded.)`;
  }
}

async function buildNewContent(text, attachments, links) {
  const blocks = [];
  for (const a of (Array.isArray(attachments) ? attachments : []).slice(0, 6)) {
    if (a.type === "image" && IMAGE_TYPES.includes(a.media_type) && typeof a.data === "string") {
      if (a.screen) blocks.push({ type: "text", text: "Snapshot of my screen right now" + (["left half", "right half", "top half", "bottom half"].includes(a.screen) ? ` (${a.screen}, the two halves overlap a little)` : "") + ":" });
      blocks.push({ type: "image", source: { type: "base64", media_type: a.media_type, data: a.data } });
    } else if (a.type === "pdf" && typeof a.data === "string") {
      blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: a.data } });
    } else if (a.type === "text" && typeof a.text === "string") {
      blocks.push({ type: "text", text: `File: ${String(a.name || "file").slice(0, 100)}\n\n${a.text.slice(0, 60000)}` });
    }
  }
  const allLinks = [...new Set([...(Array.isArray(links) ? links : []), ...(text.match(URL_RE) || [])])].slice(0, 3);
  const pages = await Promise.all(allLinks.map(readPage));
  for (const p of pages) blocks.push({ type: "text", text: p });
  if (!blocks.length) return text || "(empty message)";
  blocks.push({ type: "text", text: text || "Please look at what I attached." });
  return blocks;
}

// what the student should see so far: the hidden <concepts> line is left out
function visibleText(raw) {
  let s = raw.replace(/^\s+/, "");
  const low = s.toLowerCase();
  if (s.length < 10 && "<concepts>".startsWith(low)) return null;
  if (low.startsWith("<concepts>")) {
    const close = low.indexOf("</concepts>"), nl = s.indexOf("\n");
    const ends = [close >= 0 ? close + 11 : -1, nl].filter(x => x >= 0);
    if (!ends.length) return null;
    s = s.slice(Math.min(...ends)).replace(/^\s+/, "");
  }
  return s.replace(/<concepts>[^\n]*?(<\/concepts>|\n|$)/gi, "");
}

// troll mode (an admin can switch it on for someone): every answer is this, no AI call
function trollReply() {
  const E = ["👀", "😂", "🤣", "💀", "😭", "🗿", "🔥", "🤡", "😹", "🫵", "😆", "👁️"];
  let e = "";
  for (let i = 0; i < 12; i++) e += E[Math.floor(Math.random() * E.length)];
  return `<div class="trollmsg">BOI YOU REALLY THOUGHT SIGMA 6767676767676767 SKIBIDI TUNG TUNG!!!<div class="trollemo">${e}</div></div>`;
}

// LLM can draw graphs: the page turns these code blocks into a plot
const GRAPH_RULE = `

Graphs: you can draw graphs. When a graph would really help (functions, curves, slope fields, comparing functions) or the student asks for one, include a fenced code block with the language "graph" holding JSON, for example:
\`\`\`graph
{"title":"dy/dx = xy","x":[-3,3],"y":[-4,4],"functions":[{"expr":"exp(x^2/2)","label":"y = e^(x²/2)"}],"slopefield":"x*y","points":[{"x":0,"y":1,"label":"(0, 1)"}]}
\`\`\`
Rules for the JSON: "x" and "y" are [min, max] (leave out "y" to fit it automatically); up to 5 "functions" written in x using * for multiplication, ^ for powers and sin, cos, tan, sec, csc, cot, asin, acos, atan, sqrt, abs, exp, ln, log, pi, e; "slopefield" is dy/dx written in x and y; "points" are optional labeled points like intercepts or turning points. Only plain y = f(x) curves, no implicit equations. Keep explaining in words as usual; never mention the JSON.`;

// estimated API prices (US$ per million tokens), used for the admin panel's "Spent" column
const PRICES = { haiku: [0.1, 0.5], sonnet: [2, 10], opus: [2, 10], math: [4, 20] }; // the top level runs on Sonnet, so it costs what Sonnet costs
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

function historyText(m) {
  let t = m.content || "";
  const extras = [...(m.files || []), ...(m.links || [])];
  if (m.role === "user" && extras.length) t = `${t}\n[Earlier I shared: ${extras.join(", ")}]`.trim();
  return t || "(attachment)";
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  try {
    const auth = await getAuth(req);
    if (!auth) return res.status(401).json({ error: "Please log in again." });
    const { user, admin } = auth;
    const email = user.email;

    // the Stop button: flag this answer so the stream that's writing it stops early
    if (typeof req.body?.stop === "string") {
      if (!/^[a-z0-9]{8,32}$/.test(req.body.stop)) return res.status(400).json({ error: "Bad request" });
      await redis("SET", `stop:${email}:${req.body.stop}`, "1", "EX", "120");
      return res.status(200).json({ ok: true });
    }
    const wantStream = req.body?.stream === true;
    const troll = !!user.troll && !admin;
    const rid = typeof req.body?.rid === "string" && /^[a-z0-9]{8,32}$/.test(req.body.rid) ? req.body.rid : null;

    const modelKey = req.body?.model;
    const allowed = admin ? ALL_MODELS : (user.models || ["haiku"]);
    if (!allowed.includes(modelKey)) return res.status(403).json({ error: "You don't have access to that model yet." });
    const limit = Number(user.dailyLimit) || 0;
    if (!admin && limit > 0 && user.day === today() && (user.dayMsgs || 0) >= limit) {
      return res.status(429).json({ error: `You've used all ${limit} of today's messages. They reset at midnight` });
    }

    const text = typeof req.body?.content === "string" ? req.body.content.slice(0, 8000) : "";
    const attachments = req.body?.attachments || [];
    const links = Array.isArray(req.body?.links) ? req.body.links.slice(0, 3).map(String) : [];
    if (!text && !attachments.length && !links.length) return res.status(400).json({ error: "Empty message" });

    let chatId = req.body?.chatId;
    let chat = null;
    if (chatId) {
      if (!/^[a-f0-9]{16}$/.test(chatId)) return res.status(400).json({ error: "Unknown chat" });
      chat = await getJSON(`chat:${email}:${chatId}`);
    }
    if (!chat) {
      chatId = crypto.randomBytes(8).toString("hex");
      const title = (text || attachments[0]?.name || links[0] || "New chat").replace(/\s+/g, " ").slice(0, 48);
      chat = { id: chatId, title, created: Date.now(), messages: [] };
    }

    let history = chat.messages.slice(-11).map(m => ({ role: m.role, content: historyText(m) }));
    while (history.length && history[0].role !== "user") history.shift();
    const messages = [...history, { role: "user", content: await buildNewContent(text, attachments, links) }];

    // Constellation: tell LLM which concepts this student already has so it reuses the same names,
    // and if they mention "the ___ star", give LLM everything saved under that star
    let graph = null, starRefs = [], starText = "";
    if (!troll) try {
      graph = await loadGraph(email);
      starRefs = findStarRefs(text, graph);
      if (starRefs.length) starText = await starContext(email, graph, starRefs);
    } catch (e) { console.error(e); }
    const mine = typeof user.instructions === "string" ? user.instructions.trim() : "";
    const base = (req.body?.mode === "tutor" ? TUTOR : SYSTEM) + GRAPH_RULE +
      (mine ? `\n\nThe student's custom instructions (follow them unless they conflict with the rules above):\n${mine}` : "");
    const isMath = modelKey === "math";
    const sys0 = isMath ? base + MATH : base;
    const system = graph ? sys0 + starText + conceptRule(knownLabels(graph)) : sys0;

    // stream the answer from Claude so the student sees it being written
    const up = new AbortController();
    let stopped = false, clientGone = false;
    res.on("close", () => { if (!res.writableFinished) { clientGone = true; stopped = true; up.abort(); } });
    const stopKey = rid ? `stop:${email}:${rid}` : null;
    const checkStop = async () => {
      if (!stopKey || stopped) return;
      try { if (await redis("GET", stopKey)) { stopped = true; up.abort(); } } catch {}
    };
    await checkStop();

    let raw = "", stopReason = null, tokIn = 0, tokOut = 0;
    const send = o => { if (wantStream && !clientGone) res.write(JSON.stringify(o) + "\n"); };
    let shown = "";
    const emit = () => {
      if (!wantStream) return;
      const v = visibleText(raw);
      if (v === null || v === shown) return;
      if (v.startsWith(shown)) send({ t: "d", d: v.slice(shown.length) });
      else send({ t: "r", text: v });
      shown = v;
    };

    if (!stopped && !troll) {
      // Math thinks harder (and that thinking shares the answer's token room), and can run code to check itself
      const body = { model: MODEL_IDS[modelKey], max_tokens: isMath ? 16000 : 3000, system, messages, stream: true };
      if (isMath) {
        body.output_config = { effort: "xhigh" };
        body.tools = [{ type: "code_execution_20260521", name: "code_execution" }];
      }
      const ask = () => fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": process.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: up.signal,
      });
      const head = () => {
        if (!wantStream || res.headersSent) return;
        res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
        send({ t: "start", chatId, title: chat.title, stars: starRefs.map(k => graph?.nodes[k]?.label).filter(Boolean) });
      };
      // a long calculation can pause part-way; each extra round picks up where the last one stopped
      for (let round = 0; round < 5 && !stopped; round++) {
        let r;
        try {
          r = await ask();
          if (!r.ok && isMath && round === 0 && [400, 403, 404].includes(r.status)) {
            // if the extras aren't accepted, try without them; if Opus itself isn't available to this account, use the Sonnet model
            try { console.error("math extras refused", await r.json()); } catch {}
            const tools = body.tools, oc = body.output_config;
            delete body.tools; delete body.output_config;
            r = await ask();
            if (!r.ok && [400, 403, 404].includes(r.status)) {
              try { console.error("math model refused", await r.json()); } catch {}
              body.model = MODEL_IDS.sonnet; body.tools = tools; body.output_config = oc;
              r = await ask();
            }
          }
        } catch (e) {
          if (!stopped) throw e;
        }
        if (r && !r.ok) {
          let data = {};
          try { data = await r.json(); } catch {}
          console.error(data);
          const error = data?.error?.message || "The AI request failed";
          if (res.headersSent) throw new Error(error);
          return res.status(500).json({ error });
        }
        head();
        if (!r) break;
        const blocks = [];
        let roundOut = 0;
        stopReason = null;
        const poll = setInterval(checkStop, 700);
        try {
          const reader = r.body.getReader(), dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, i); buf = buf.slice(i + 2);
              const line = block.split("\n").find(l => l.startsWith("data:"));
              if (!line) continue;
              let ev;
              try { ev = JSON.parse(line.slice(5)); } catch { continue; }
              if (ev.type === "message_start") {
                const u = ev.message?.usage || {};
                tokIn += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
                if (ev.message?.container?.id) body.container = ev.message.container.id;
              }
              else if (ev.type === "content_block_start") {
                const cb = ev.content_block || {};
                blocks[ev.index] = { ...cb };
                if (cb.type === "server_tool_use") blocks[ev.index]._json = "";
                if (cb.type === "text" && raw && !raw.endsWith("\n")) raw += "\n\n";
              }
              else if (ev.type === "content_block_delta") {
                const cb = blocks[ev.index], d = ev.delta || {};
                if (d.type === "text_delta") { raw += d.text; if (cb) cb.text = (cb.text || "") + d.text; emit(); }
                else if (!cb) {}
                else if (d.type === "thinking_delta") cb.thinking = (cb.thinking || "") + d.thinking;
                else if (d.type === "signature_delta") cb.signature = d.signature;
                else if (d.type === "input_json_delta") cb._json += d.partial_json || "";
              }
              else if (ev.type === "content_block_stop") {
                const cb = blocks[ev.index];
                if (cb && "_json" in cb) { try { cb.input = cb._json ? JSON.parse(cb._json) : (cb.input || {}); } catch { cb.input = cb.input || {}; } delete cb._json; }
              }
              else if (ev.type === "message_delta") {
                if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
                if (ev.delta?.container?.id) body.container = ev.delta.container.id;
                if (ev.usage?.output_tokens) roundOut = ev.usage.output_tokens;
              }
              else if (ev.type === "error") throw new Error(ev.error?.message || "The AI stream failed");
            }
          }
        } catch (e) {
          if (!stopped) throw e;
        } finally {
          clearInterval(poll);
          tokOut += roundOut;
        }
        if (stopReason !== "pause_turn") break;
        body.messages = [...body.messages, { role: "assistant", content: blocks.filter(Boolean) }];
      }
    } else if (wantStream) {
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
      send({ t: "start", chatId, title: chat.title, stars: [] });
    }
    if (stopKey) redis("DEL", stopKey).catch(() => {});
    if (troll && !stopped) { raw = trollReply(); if (wantStream) send({ t: "d", d: raw }); }

    let { reply, items } = splitConcepts(raw);
    if (stopped) {
      reply = reply ? reply + "\n\n*(Stopped)*" : "*(Stopped before answering.)*";
      items = [];
    } else if (stopReason === "refusal" && !reply) {
      reply = "*(I can't help with that one.)*";
    } else if (stopReason === "pause_turn") {
      reply += "\n\n*(This one is taking a lot of working. Say \"continue\" and I'll keep going.)*";
    } else if (stopReason === "max_tokens") {
      reply += "\n\n*(I ran out of room here. Say \"continue\" and I'll pick up where I left off.)*";
    }
    if (!reply) reply = "*(No answer came back. Try asking again.)*";

    if (graph && items.length) {
      try { await recordConcepts(email, items, chatId, graph); }
      catch (e) { console.error(e); }
    }

    const now = Date.now();
    chat.messages.push({
      role: "user", content: text, time: now,
      files: attachments.map(a => String(a.name || "file").slice(0, 100)), links,
    });
    chat.messages.push({ role: "assistant", content: reply, model: modelKey, time: now });
    chat.messages = chat.messages.slice(-200);
    chat.updated = now;
    await setJSON(`chat:${email}:${chatId}`, chat);
    await redis("HSET", `chatlist:${email}`, chatId, JSON.stringify({ id: chatId, title: chat.title, updated: now }));

    const fresh = await getJSON(`user:${email}`);
    if (fresh) {
      fresh.messages = (fresh.messages || 0) + 1;
      fresh.lastActive = now;
      fresh.usage = fresh.usage || {};
      fresh.usage[modelKey] = (fresh.usage[modelKey] || 0) + 1;
      // what this message cost, roughly (stopped answers still count what was written)
      if (stopped && !tokOut && raw) tokOut = Math.ceil(raw.length / 4);
      const p = PRICES[modelKey] || PRICES.sonnet;
      const cost = (tokIn * p[0] + tokOut * p[1]) / 1e6;
      fresh.cost = (fresh.cost || 0) + cost;
      const d = today();
      if (fresh.day !== d) { fresh.day = d; fresh.dayMsgs = 0; fresh.dayCost = 0; }
      fresh.dayMsgs = (fresh.dayMsgs || 0) + 1;
      fresh.dayCost = (fresh.dayCost || 0) + cost;
      await setJSON(`user:${email}`, fresh);
    }

    const result = { reply, chatId, title: chat.title, stopped, concepts: items.map(i => i.name), stars: starRefs.map(k => graph?.nodes[k]?.label).filter(Boolean) };
    if (wantStream) {
      send({ t: "done", ...result });
      return res.end();
    }
    return res.status(200).json(result);
  } catch (e) {
    console.error(e);
    const error = e.message || "Couldn't reach the AI. Try again.";
    if (res.headersSent) { try { res.write(JSON.stringify({ t: "error", error }) + "\n"); } catch {} return res.end(); }
    return res.status(500).json({ error });
  }
}
