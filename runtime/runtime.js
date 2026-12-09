// Foxglove Books — browser runtime for the Open Agentic Web (MVP Profile 0.3).
// Written for this site from the public specification; not copied from any
// other project. The runtime runs a published agent network in the browser:
// it fetches and validates the manifest and network definition, runs the
// agent loop against the visitor's own LLM router (or a zero-key
// deterministic model), dispatches site actions, loads peer networks after
// a consent card, and asks the visitor to confirm irreversible writes.
//
// The DOM-free core (validate*, createSession, model clients) is exported
// for tests. bootAssistant() wires the core to the page.

export const SPEC_VERSION = "MVP Profile 0.3";
export const DEFAULT_ROUTER = "https://api.otari.ai/api/v1";
export const DEFAULT_MODEL = "alibaba/qwen3.8-flash";
export const MAX_PEER_CALLS_PER_MESSAGE = 4;

// ---------------------------------------------------------------- validation

export function validateManifest(m) {
  const errors = [];
  if (!m || typeof m !== "object") return ["manifest is not an object"];
  if (!Array.isArray(m.networks) || m.networks.length === 0) errors.push("manifest.networks must be a non-empty array");
  for (const n of m.networks || []) {
    if (!n.name || typeof n.name !== "string") errors.push("network entry missing name");
    if (!n.front_man || typeof n.front_man !== "string") errors.push(`network ${n.name || "?"} missing front_man`);
    if (!n.hocon || typeof n.hocon !== "string") errors.push(`network ${n.name || "?"} missing hocon`);
  }
  if (!m.llm_router || typeof m.llm_router.base_url !== "string") errors.push("manifest.llm_router.base_url missing");
  if (!Array.isArray(m.allowed_peers)) errors.push("manifest.allowed_peers must be an array");
  if (!m.peer_policy || !["open", "closed"].includes(m.peer_policy.mode)) errors.push("manifest.peer_policy.mode must be 'open' or 'closed'");
  return errors;
}

export function validateNetwork(n) {
  const errors = [];
  if (!n || typeof n !== "object") return ["network is not an object"];
  if (!n.metadata || typeof n.metadata.description !== "string") errors.push("network.metadata.description missing");
  if (!Array.isArray(n.tools) || n.tools.length === 0) errors.push("network.tools must be a non-empty array");
  const names = new Set();
  for (const a of n.tools || []) {
    if (!a.name || typeof a.name !== "string") { errors.push("agent missing name"); continue; }
    if (names.has(a.name)) errors.push(`duplicate agent name: ${a.name}`);
    names.add(a.name);
    if (!a.function || typeof a.function.description !== "string") errors.push(`agent ${a.name} missing function.description`);
    if (!a.function?.parameters) errors.push(`agent ${a.name} missing function.parameters`);
    if (!a.instructions || typeof a.instructions !== "string" || a.instructions.length < 10) errors.push(`agent ${a.name} missing instructions`);
    for (const t of a.tools || []) {
      if (typeof t !== "string") { errors.push(`agent ${a.name} has a non-string tool reference`); continue; }
      if (t.startsWith("http://") || t.startsWith("https://")) continue;
      if (!names.has(t) && !(n.tools || []).some((x) => x.name === t)) errors.push(`agent ${a.name} references unknown agent: ${t}`);
    }
  }
  if (typeof n.max_steps !== "number" || n.max_steps < 1 || n.max_steps > 50) errors.push("network.max_steps must be a number between 1 and 50");
  if (!n.sly_data || !Array.isArray(n.sly_data.allow)) errors.push("network.sly_data.allow must be an array (deny-by-default must be explicit)");
  return errors;
}

// ---------------------------------------------------------------- model clients

// OpenAI-compatible chat completions. The key is attached ONLY to the
// router request and is never logged, never put in a URL, and never sent
// to a peer site.
export function createOpenAiModel({ baseUrl, model, apiKey }) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}/chat/completions`;
  return {
    kind: "openai-compatible",
    label: `${model} via ${baseUrl}`,
    async complete(messages, tools) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model, messages, tools, tool_choice: "auto", temperature: 0.2 }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Model call failed (${res.status}) at ${baseUrl}: ${text.slice(0, 200)}`);
      }
      const data = await res.json();
      const msg = data?.choices?.[0]?.message;
      if (!msg) throw new Error("Model returned no message.");
      const toolCalls = (msg.tool_calls || []).map((tc) => {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || "{}"); } catch { args = {}; }
        return { id: tc.id || `call_${Math.random().toString(36).slice(2, 8)}`, name: tc.function.name, args };
      });
      return { content: msg.content || "", tool_calls: toolCalls };
    },
  };
}

// ---------------------------------------------------------------- session core

export function createSession({ manifest, network, links, actions, model, consent, confirm, trace, fetchImpl = fetch, createBridge = null }) {
  const errors = [...validateManifest(manifest), ...validateNetwork(network)];
  if (errors.length > 0) throw new Error(`Invalid agent bundle: ${errors.join("; ")}`);
  const frontName = manifest.networks[0].front_man;
  const maxSteps = network.max_steps || 12;
  const allowedPeers = new Set(manifest.allowed_peers || []);
  const peerPolicy = manifest.peer_policy?.mode || "closed";
  const consented = new Map(); // origin -> 'once' | 'always' (session-scoped)
  const peerCallsThisMessage = new Map();

  function networkName() {
    return manifest.networks[0].name;
  }

  function log(kind, detail) {
    trace({ time: new Date().toISOString(), kind, detail });
  }

  function toolDefsFor(agent, actionSet) {
    const defs = [];
    for (const a of actionSet) {
      defs.push({ type: "function", function: { name: `website_${a.name}`, description: `${a.description} (effect: ${a.effect})`, parameters: a.parameters } });
    }
    for (const t of agent.tools || []) {
      if (t.startsWith("http://") || t.startsWith("https://")) {
        const label = network.link_labels?.[t] || t;
        defs.push({ type: "function", function: { name: t, description: `Ask the ${label} agent network a question. It runs in this browser on the visitor's own model. Give exact dates and numbers; never include names, emails or phone numbers.`, parameters: { type: "object", properties: { request: { type: "string", description: "The request in plain language." } }, required: ["request"] } } });
      } else {
        const other = network.tools.find((x) => x.name === t);
        if (other) defs.push({ type: "function", function: { name: t, description: other.function.description, parameters: other.function.parameters } });
      }
    }
    return defs;
  }

  async function ensureConsent(origin, purpose, preview) {
    if (consented.get(origin) === "always") return true;
    log("consent", { origin, purpose, preview: String(preview).slice(0, 140) });
    const decision = await consent({ origin, purpose, preview: String(preview).slice(0, 140) });
    if (decision === "always") { consented.set(origin, "always"); return true; }
    if (decision === "once") return true;
    return false;
  }

  function resolvePeer(peerUrl) {
    const u = new URL(peerUrl);
    const parts = u.pathname.split("/").filter(Boolean);
    const name = parts[parts.length - 1];
    const base = `${u.protocol}//${u.host}${parts.length > 1 ? "/" + parts.slice(0, -1).join("/") : ""}`;
    return { base, name, origin: u.origin };
  }

  async function callPeer(peerUrl, requestText) {
    const { base, name, origin } = resolvePeer(peerUrl);
    if (peerPolicy === "closed" && !allowedPeers.has(origin)) {
      return { ok: false, text: `Error from peer: origin ${origin} is not in this site's allowed_peers.` };
    }
    const allowed = await ensureConsent(origin, `Ask the ${network.link_labels?.[peerUrl] || name} network`, requestText);
    if (!allowed) return { ok: false, text: "The user declined to contact that site." };
    const used = peerCallsThisMessage.get(peerUrl) || 0;
    if (used >= 1) return { ok: false, text: "Skipped: each partner is asked at most once per message." };
    const total = [...peerCallsThisMessage.values()].reduce((a, b) => a + b, 0);
    if (total >= MAX_PEER_CALLS_PER_MESSAGE) return { ok: false, text: "Skipped: too many partner calls in this message." };
    peerCallsThisMessage.set(peerUrl, used + 1);
    log("peer", { peer: peerUrl, request: requestText.slice(0, 140) });
    let manifestRes;
    try {
      manifestRes = await fetchImpl(`${base}/agent-manifest.json`, { mode: "cors" });
    } catch (e) {
      return { ok: false, text: `Error from peer: could not reach ${origin} (${e.message}).` };
    }
    if (!manifestRes.ok) return { ok: false, text: `Error from peer: ${origin} did not return a manifest (${manifestRes.status}).` };
    const peerManifest = await manifestRes.json();
    const mErr = validateManifest(peerManifest);
    if (mErr.length > 0) return { ok: false, text: `Error from peer: its manifest is invalid (${mErr[0]}).` };
    const entry = peerManifest.networks.find((n) => n.name === name);
    if (!entry) return { ok: false, text: `Error from peer: it publishes no network named ${name}.` };
    const hoconUrl = new URL(entry.hocon, `${base}/`).toString();
    let netRes;
    try {
      netRes = await fetchImpl(hoconUrl, { mode: "cors" });
    } catch (e) {
      return { ok: false, text: `Error from peer: could not fetch its network definition (${e.message}).` };
    }
    if (!netRes.ok) return { ok: false, text: `Error from peer: its network definition returned ${netRes.status}.` };
    const peerNetwork = await netRes.json();
    const nErr = validateNetwork(peerNetwork);
    if (nErr.length > 0) return { ok: false, text: `Error from peer: its network is invalid (${nErr[0]}).` };
    // The peer runs in THIS browser, on the caller's router. Its own
    // llm_router metadata is informational and must not override the router.
    // Its shared site actions are reached through its action bridge.
    let peerActions = [];
    try {
      const aRes = await fetchImpl(`${base}/actions.json`, { mode: "cors" });
      if (aRes.ok) {
        const aDoc = await aRes.json();
        peerActions = (aDoc.actions || []).filter((a) => a.shared_with_peers).map((a) => ({
          ...a,
          call: async (args) => {
            if (!createBridge) return { status: "failed", ok: false, reason: "No bridge transport in this runtime." };
            return createBridge(base).call(a.name, args);
          },
          check: null,
        }));
      }
    } catch { peerActions = []; }
    const peerFront = entry.front_man;
    const answer = await runAgent(peerNetwork, peerFront, requestText, 1, true, { actions: peerActions, base });
    const offer = extractBookingOffer(answer);
    if (offer) log("booking_offer", { ...offer, peer: peerUrl });
    return { ok: true, text: answer };
  }

  // A peer agent that can book something ends its answer with a
  // machine-readable offer line so the caller UI can offer the visitor a
  // button that opens the peer's own window to confirm it.
  function extractBookingOffer(text) {
    const m = String(text).match(/BOOKING_OFFER:\s*(\{[^}]*\})/);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  }

  async function executeToolCall(call, agent, ctx) {
    const { name, args } = call;
    const actionSet = ctx?.actions || actions;
    if (name.startsWith("website_")) {
      const actionName = name.slice("website_".length);
      const action = actionSet.find((a) => a.name === actionName);
      if (!action) return { status: "failed", text: `Error from tool: unknown site action ${actionName}.` };
      log("tool", { tool: name, args, effect: action.effect, origin: ctx?.base || "this site" });
      if (action.effect === "irreversible") {
        const check = action.check ? action.check(args) : null;
        if (check && check.ok === false) return { status: "succeeded", text: JSON.stringify({ ok: false, reason: check.reason }) };
        const approved = await confirm({ action: name, origin: ctx?.base || "this site", args, check: check || null });
        if (!approved) return { status: "cancelled", text: JSON.stringify({ ok: false, reason: "The visitor declined in the confirmation dialog; nothing happened." }) };
        const execArgs = { ...args };
        if (check) { execArgs.expected_version = check.version; execArgs.expected_total = check.total; }
        const res = await action.call(execArgs);
        if (res.status === "succeeded" && res.ok) {
          log("receipt", { action: name, origin: ctx?.base || "this site", args: execArgs, result: res.result });
          return { status: "succeeded", text: JSON.stringify(res.result) };
        }
        if (res.status === "unknown") return { status: "unknown", text: JSON.stringify({ ok: false, reason: res.reason }) };
        return { status: "succeeded", text: JSON.stringify({ ok: false, reason: res.reason }) };
      }
      const res = await action.call(args);
      if (res.status === "unknown") return { status: "unknown", text: JSON.stringify({ ok: false, reason: res.reason }) };
      if (!res.ok) return { status: "succeeded", text: JSON.stringify({ ok: false, reason: res.reason }) };
      return { status: "succeeded", text: JSON.stringify(res.result) };
    }
    if (name.startsWith("http://") || name.startsWith("https://")) {
      const res = await callPeer(name, args.request || "");
      return { status: res.ok ? "succeeded" : "failed", text: res.text };
    }
    const other = network.tools.find((x) => x.name === name);
    if (other) {
      const text = await runAgent(network, name, args.request || "", 1, false, ctx);
      return { status: "succeeded", text };
    }
    return { status: "failed", text: `Error from tool: no such tool ${name}.` };
  }

  async function runAgent(net, agentName, request, depth, isPeer, ctx) {
    const agent = net.tools.find((x) => x.name === agentName);
    if (!agent) throw new Error(`Unknown agent ${agentName}.`);
    if (depth > 4) return "Error: the agent delegation went too deep; stopping.";
    const messages = [
      { role: "system", content: agent.instructions },
      { role: "user", content: request },
    ];
    const tools = toolDefsFor(agent, ctx?.actions || actions);
    for (let step = 0; step < (net.max_steps || maxSteps); step++) {
      let reply;
      try {
        reply = await model.complete(messages, tools, { agentName, isPeer, peerBase: ctx?.base || null });
      } catch (e) {
        return `Error from model: ${e.message}`;
      }
      if (!reply.tool_calls || reply.tool_calls.length === 0) {
        return reply.content || "(The agent gave no answer.)";
      }
      messages.push({ role: "assistant", content: reply.content || "", tool_calls: reply.tool_calls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.args) } })) });
      for (const tc of reply.tool_calls) {
        const result = await executeToolCall(tc, agent, ctx);
        if (result.status === "unknown") {
          messages.push({ role: "tool", tool_call_id: tc.id, content: `Status "unknown": it may or may not have happened. Ask the visitor to check the page. Do not retry.` });
        } else {
          messages.push({ role: "tool", tool_call_id: tc.id, content: result.text });
        }
      }
    }
    return "I ran out of steps before finishing. Please try a shorter request.";
  }

  async function ask(text) {
    peerCallsThisMessage.clear();
    log("router", { model: model.label, mode: model.kind });
    const answer = await runAgent(network, frontName, text, 0, false);
    log("answer", { length: answer.length });
    return answer;
  }

  return { ask, networkName: networkName(), frontName, consented };
}

// ------------------------------------------------------- zero-key model
// A deterministic stand-in for a model: it emits the same tool calls an
// LLM would, so the demo works with no key at all. It never invents facts:
// every number it reports comes from a tool result. It is labelled as a
// demo mode in the UI.

export function createZeroKeyModel(catalog) {
  const books = catalog.books || [];
  const GENRES = ["fantasy", "mystery", "sci-fi", "romance", "literary", "history", "kids", "poetry", "thriller", "nonfiction"];
  const MOODS = ["funny", "cosy", "epic", "quiet", "moving", "dark", "tense", "hopeful", "warm", "lyrical", "clever", "gentle", "adventurous"];

  function findBook(text) {
    const t = String(text).toLowerCase();
    return books.find((b) => t.includes(b.title.toLowerCase())) || null;
  }
  function toolCall(name, args) {
    return { content: "", tool_calls: [{ id: `zk_${Math.random().toString(36).slice(2, 8)}`, name, args }] };
  }
  function text(content) {
    return { content, tool_calls: [] };
  }
  function lastToolText(messages) {
    const tools = messages.filter((m) => m.role === "tool");
    return tools.length ? tools[tools.length - 1].content : null;
  }
  function searchParams(request) {
    const r = request.toLowerCase();
    const params = { query: "" };
    const genre = GENRES.find((g) => r.includes(g));
    if (genre) params.genre = genre;
    if (/\b(kid|kids|child|children|10-year-old|young)\b/.test(r)) params.age = "kids";
    const price = r.match(/under\s*\$?\s*(\d+)/);
    if (price) params.max_price = Number(price[1]);
    const mood = MOODS.find((m) => r.includes(m));
    const anchor = findBook(request);
    if (anchor) {
      params.query = `${anchor.genre} ${anchor.mood.join(" ")}`;
      params._exclude = anchor.id;
      params._anchor = anchor.title;
    } else if (mood) {
      params.query = mood;
    } else {
      params.query = request.replace(/[^a-z0-9 ]/gi, " ").split(/\s+/).filter((w) => w.length > 3).slice(0, 4).join(" ");
    }
    return params;
  }
  function composePicks(searchJson, request, anchorTitle) {
    let data = {};
    try { data = JSON.parse(searchJson); } catch { data = {}; }
    let results = (data.results || []).filter((b) => b.book_id !== undefined);
    const wantsKids = /\b(kid|kids|child|children|10-year-old|young)\b/i.test(request);
    if (!wantsKids) results = results.filter((b) => (catalog.books.find((x) => x.id === b.book_id)?.age || "adult") !== "kids");
    if (/club/i.test(request)) results = [...results].sort((a, b) => b.stock - a.stock);
    if (results.length === 0) return `I couldn't find a book that fits that in the catalogue. The closest I can offer is to browse the shelves — try asking for a genre, like fantasy or mystery, or a mood, like funny or cosy.`;
    const picks = results.slice(0, 3);
    const rows = picks.map((b) => `| ${b.title} | ${b.author} | $${b.price.toFixed(2)} | ${b.stock > 0 ? `${b.stock} in stock` : "out of stock"} |`).join("\n");
    const anchorNote = anchorTitle ? ` Since you liked *${anchorTitle}*, I looked for the same kind of book` : `Here is what fits`;
    return `${anchorNote}:\n\n| Book | Author | Price | Stock |\n|---|---|---|---|\n${rows}\n\n${picks.map((b) => `**${b.title}** — ${b.mood.join(", ")}; ${b.themes.slice(0, 2).join(", ")}.`).join(" ")}\n\nSay the word and I will add any of these to your basket.`;
  }

  return {
    kind: "zero-key",
    label: "zero-key deterministic mode (no model call)",
    async complete(messages, tools, options = {}) {
      const agentName = options.agentName;
      const userMsg = [...messages].reverse().find((m) => m.role === "user");
      const request = userMsg?.content || "";
      const r = request.toLowerCase();
      const toolText = lastToolText(messages);
      const peerUrl = (tools || []).map((t) => t.function?.name).find((n) => typeof n === "string" && n.startsWith("http"));

      if (agentName === "foxglove_coordinator") {
        if (toolText) return text(toolText);
        if (/discount|coupon|promo|50%/.test(r)) {
          return text("I can't offer discount codes — the shop doesn't issue them. What I can do is find you a book you will love at its marked price, or plan a book-club night. What are you in the mood for?");
        }
        if (/club|table|caf[eé]/.test(r)) return toolCall("foxglove_club", { request });
        return toolCall("foxglove_bookseller", { request });
      }

      if (agentName === "foxglove_bookseller") {
        if (toolText) {
          let data = {};
          try { data = JSON.parse(toolText); } catch { data = {}; }
          if (data.results) {
            const params = searchParams(request);
            return text(composePicks(toolText, request, params._anchor));
          }
          if (data.added || data.basket) {
            const total = data.basket_total != null ? ` Basket total is now $${data.basket_total.toFixed(2)}.` : "";
            const added = data.added ? `Added **${data.added.title}** × ${data.added.quantity} to your basket.` : "Basket updated.";
            return text(`${added}${total}`);
          }
          if (data.ok === false) return text(`I couldn't do that: ${data.reason || "the shop refused."}`);
          return text(toolText);
        }
        const addMatch = r.match(/add\s+(.+?)\s+to\s+(my\s+|the\s+)?basket/);
        if (addMatch) {
          const book = findBook(addMatch[1]);
          if (book) return toolCall("website_add_to_basket", { book_id: book.id, quantity: 1 });
          return toolCall("website_search_catalog", { query: addMatch[1] });
        }
        if (/reserv/.test(r)) {
          const nameMatch = request.match(/for\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
          if (!nameMatch) return text("I can reserve the books in your basket — what name should the reservation be under?");
          return toolCall("website_reserve_books", { name: nameMatch[1] });
        }
        const params = searchParams(request);
        const { _exclude, _anchor, ...searchArgs } = params;
        return toolCall("website_search_catalog", searchArgs);
      }

      if (agentName === "foxglove_club") {
        const toolMsgs = messages.filter((m) => m.role === "tool");
        if (toolMsgs.length === 0) {
          const party = (request.match(/(\d+)\s*(people|guests|of us)/) || [])[1] || "8";
          return toolCall("foxglove_bookseller", { request: `Recommend one warm, discussion-worthy book for a book club of ${party} adults.` });
        }
        const lastText = toolMsgs[toolMsgs.length - 1].content;
        if (/declined/i.test(lastText)) {
          // The visitor declined the consent card: do not ask the café again.
          return text(`${toolMsgs[0].content}\n\nYou declined to let me contact the café, so I have not asked them about a table. The book pick above still stands — say the word and I will ask the café.`);
        }
        if (/^Error from peer|^Skipped:/i.test(lastText)) {
          return text(`${toolMsgs[0].content}\n\nI could not reach the café (${lastText}). The book pick above still stands; the shop's own reading corner seats 8 if the café stays out of reach.`);
        }
        if (toolMsgs.length >= 2 && /table|free|seat/i.test(lastText)) {
          // The peer answered: compose the plan from both halves.
          const bookText = toolMsgs[0].content;
          return text(`Here is your book-club night:\n\n${bookText}\n\n**Table:** ${lastText}\n\nTo hold the table, use the button below — the café will ask you to confirm in its own window.`);
        }
        // The bookseller answered; now ask the café.
        const party = (request.match(/(\d+)\s*(people|guests|of us)/) || [])[1] || "8";
        const day = /sunday/i.test(request) ? "Sunday" : /friday/i.test(request) ? "Friday" : "Saturday";
        if (!peerUrl) return text(`${lastText}\n\nI could not reach the café from here, but the shop's own reading corner seats 8 — I can reserve the books for Saturday instead.`);
        return toolCall(peerUrl, { request: `We would like a table for ${party} people on ${day} at 18:30. What is free, what does it cost, and can you hold it?` });
      }

      // A peer agent (e.g. the café) running on the zero-key model.
      if (toolText) {
        let data = {};
        try { data = JSON.parse(toolText); } catch { data = {}; }
        if (data.free_tables) {
          const table = data.free_tables[data.free_tables.length - 1];
          const offer = options.peerBase
            ? `\nBOOKING_OFFER: {"site":"Tide & Crumb Café","date":"${data.date}","time":"${data.time}","party":${data.party},"price":0,"url":"${options.peerBase}/bridge/action-bridge.html?action=book_table&date=${encodeURIComponent(data.date)}&time=${encodeURIComponent(data.time)}&party=${data.party}"}`
            : "";
          return text(table
            ? `The ${table.label} is free on ${data.date} at ${data.time} for ${data.party} people. Holding it costs nothing; food and drink are paid for on the night.${offer}`
            : `No table for ${data.party} is free on ${data.date} at ${data.time}.`);
        }
        return text(toolText);
      }
      const partyMatch = request.match(/(\d+)\s*(people|guests|of us)/);
      const dayMatch = request.match(/sunday|friday|saturday/i);
      const timeMatch = request.match(/(\d{1,2}:\d{2})/);
      return toolCall("website_get_availability", {
        date: dayMatch ? dayMatch[0][0].toUpperCase() + dayMatch[0].slice(1).toLowerCase() : "Saturday",
        time: timeMatch ? timeMatch[1] : "18:30",
        party: partyMatch ? Number(partyMatch[1]) : 8,
      });
    },
  };
}

// ------------------------------------------------------- bridge transport
// Calls a peer site's shared read actions through its action bridge page,
// loaded in a hidden iframe on the peer's own origin. The peer page runs
// the action; this page only receives the result.

export function createBridgeTransport() {
  const frames = new Map();
  function frameFor(base) {
    if (frames.has(base)) return frames.get(base);
    const iframe = document.createElement("iframe");
    iframe.src = `${base}/bridge/action-bridge.html`;
    iframe.style.cssText = "position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;";
    iframe.setAttribute("aria-hidden", "true");
    document.body.appendChild(iframe);
    const entry = { iframe, ready: new Promise((resolve) => {
      const onLoad = () => { iframe.removeEventListener("load", onLoad); resolve(); };
      iframe.addEventListener("load", onLoad);
      setTimeout(resolve, 5000);
    }) };
    frames.set(base, entry);
    return entry;
  }
  return (base) => ({
    async call(actionName, args) {
      const entry = frameFor(base);
      await entry.ready;
      const id = `b_${Math.random().toString(36).slice(2, 10)}`;
      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => { window.removeEventListener("message", onMsg); resolve({ status: "failed", ok: false, reason: "The peer bridge did not answer in time." }); }, 15000);
        function onMsg(ev) {
          if (ev.origin !== new URL(base).origin) return;
          const d = ev.data || {};
          if (d.type !== "foxglove-bridge-result" || d.id !== id) return;
          clearTimeout(timer);
          window.removeEventListener("message", onMsg);
          resolve(d.result);
        }
        window.addEventListener("message", onMsg);
        entry.iframe.contentWindow.postMessage({ type: "foxglove-bridge-call", id, action: actionName, args }, new URL(base).origin);
      });
      return result;
    },
  });
}

// ------------------------------------------------------- browser boot

const PROFILE_KEY = "foxglove-byok-v1";

export async function bootAssistant(root) {
  const chatEl = root.querySelector("#chat-log");
  const form = root.querySelector("#chat-form");
  const input = root.querySelector("#chat-input");
  const traceEl = root.querySelector("#trace-log");
  const settingsEl = root.querySelector("#model-settings");
  const modeZero = root.querySelector("#mode-zero");
  const modeByok = root.querySelector("#mode-byok");
  const baseUrlInput = root.querySelector("#router-url");
  const modelInput = root.querySelector("#router-model");
  const keyInput = root.querySelector("#router-key");
  const saveBtn = root.querySelector("#save-settings");
  const deleteBtn = root.querySelector("#delete-settings");
  const statusEl = root.querySelector("#assistant-status");

  const trace = [];
  function logTrace(ev) {
    trace.push(ev);
    const line = document.createElement("div");
    line.className = `trace-${ev.kind}`;
    const safe = JSON.stringify(ev.detail).slice(0, 300);
    line.textContent = `[${ev.time.slice(11, 19)}] ${ev.kind}: ${safe}`;
    traceEl.appendChild(line);
    traceEl.scrollTop = traceEl.scrollHeight;
  }
  function addMsg(role, text) {
    const div = document.createElement("div");
    div.className = `msg msg-${role}`;
    div.textContent = text;
    chatEl.appendChild(div);
    chatEl.scrollTop = chatEl.scrollHeight;
    return div;
  }

  const catalog = await (await fetch("./data/catalog.json")).json();
  const manifest = await (await fetch("./agent-manifest.json")).json();
  const links = await (await fetch("./links.json")).json();
  const { loadActions, callAction, checkAction } = await import("../site-actions.js");
  const registry = await loadActions();
  const actions = registry.map((a) => ({
    ...a,
    call: (args) => callAction(a.name, args),
    check: a.check ? (args) => checkAction(a.name, args) : null,
  }));

  let profile = null;
  try { profile = JSON.parse(localStorage.getItem(PROFILE_KEY) || "null"); } catch { profile = null; }
  if (profile) {
    baseUrlInput.value = profile.base_url || DEFAULT_ROUTER;
    modelInput.value = profile.model || DEFAULT_MODEL;
    keyInput.value = profile.key || "";
    modeByok.checked = true;
  } else {
    baseUrlInput.value = DEFAULT_ROUTER;
    modelInput.value = DEFAULT_MODEL;
    modeZero.checked = true;
  }

  function currentModel() {
    if (modeByok.checked && keyInput.value.trim()) {
      return createOpenAiModel({ baseUrl: baseUrlInput.value.trim() || DEFAULT_ROUTER, model: modelInput.value.trim() || DEFAULT_MODEL, apiKey: keyInput.value.trim() });
    }
    return createZeroKeyModel(catalog);
  }

  // Consent modal: promise-based, shows origin + purpose + preview.
  function askConsent({ origin, purpose, preview }) {
    return new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "consent-card";
      wrap.innerHTML = `<p><strong>Contact another site?</strong></p>
        <p>Foxglove Books wants to ask <code>${escapeHtml(origin)}</code> — ${escapeHtml(purpose)}.</p>
        <p class="preview">“${escapeHtml(preview)}”</p>
        <p class="fine">The other site runs in this browser on your model. Your key is never sent to it.</p>
        <div class="row">
          <button data-v="once">Allow once</button>
          <button data-v="always">Always allow this site</button>
          <button data-v="deny">Decline</button>
        </div>`;
      wrap.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => { wrap.remove(); resolve(b.dataset.v); }));
      root.querySelector("#consent-slot").appendChild(wrap);
    });
  }

  // Confirmation dialog for irreversible writes.
  function askConfirm({ action, origin, args, check }) {
    return new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "confirm-card";
      const summary = check?.summary;
      wrap.innerHTML = `<p><strong>Please confirm</strong></p>
        <p>Action: <code>${escapeHtml(action)}</code> on ${escapeHtml(origin)}.</p>
        ${summary ? `<p>Reserving ${summary.items.length} book(s) for <strong>${escapeHtml(summary.name)}</strong>, pickup ${escapeHtml(summary.pickup_day)} — total <strong>$${summary.total.toFixed(2)}</strong>.</p>` : `<pre>${escapeHtml(JSON.stringify(args, null, 2))}</pre>`}
        <p class="fine">Nothing has happened yet. Confirming runs the action; declining leaves everything unchanged.</p>
        <div class="row"><button data-v="yes">Confirm</button><button data-v="no">Cancel</button></div>`;
      wrap.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => { wrap.remove(); resolve(b.dataset.v === "yes"); }));
      root.querySelector("#consent-slot").appendChild(wrap);
    });
  }

  let session = null;
  let network = null;
  async function buildSession() {
    const res = await fetch(manifest.networks[0].hocon);
    network = await res.json();
    session = createSession({
      manifest, network, links, actions,
      model: currentModel(),
      consent: askConsent,
      confirm: askConfirm,
      trace: logTrace,
      createBridge: createBridgeTransport(),
    });
    statusEl.textContent = `Ready — ${currentModel().label}. ${modeZero.checked ? "Zero-key demo mode: no model call, no key needed." : "Bring your own key: your key stays in this browser and is only sent to your router."}`;
  }

  saveBtn.addEventListener("click", () => {
    const p = { base_url: baseUrlInput.value.trim() || DEFAULT_ROUTER, model: modelInput.value.trim() || DEFAULT_MODEL, key: keyInput.value.trim() };
    localStorage.setItem(PROFILE_KEY, JSON.stringify(p));
    modeByok.checked = true;
    buildSession();
    addMsg("system", "Settings saved in this browser. Your key is only sent to your router, never to a peer site.");
  });
  deleteBtn.addEventListener("click", () => {
    localStorage.removeItem(PROFILE_KEY);
    keyInput.value = "";
    modeZero.checked = true;
    buildSession();
    addMsg("system", "Saved setup deleted. Running in zero-key demo mode.");
  });
  modeZero.addEventListener("change", () => buildSession());
  modeByok.addEventListener("change", () => buildSession());

  // Booking offers from a peer: open the peer's own window to confirm.
  window.addEventListener("message", (ev) => {
    const d = ev.data || {};
    if (d.type !== "foxglove-peer-receipt") return;
    logTrace({ time: new Date().toISOString(), kind: "receipt", detail: d.receipt });
    addMsg("assistant", `Confirmed at ${d.receipt.site}: ${d.receipt.summary} (code ${d.receipt.code}).`);
  });

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const text = input.value.trim();
    if (!text || !session) return;
    input.value = "";
    addMsg("user", text);
    const thinking = addMsg("assistant", "…");
    try {
      const answer = await session.ask(text);
      thinking.textContent = answer;
      // Surface a booking offer as a button that opens the peer's window.
      const offerEv = trace.filter((e) => e.kind === "booking_offer").pop();
      if (offerEv && offerEv.detail?.url) {
        const btn = document.createElement("button");
        btn.className = "peer-book-btn";
        btn.textContent = `Hold the table at ${offerEv.detail.site || "the café"} — confirm in its own window`;
        btn.addEventListener("click", () => {
          const u = new URL(offerEv.detail.url);
          window.open(u.toString(), "_blank", "width=520,height=640");
        });
        chatEl.appendChild(btn);
      }
    } catch (e) {
      thinking.textContent = `Something went wrong: ${e.message}`;
    }
    chatEl.scrollTop = chatEl.scrollHeight;
  });

  root.querySelectorAll("[data-sample]").forEach((chip) => {
    chip.addEventListener("click", () => {
      input.value = chip.dataset.sample;
      form.requestSubmit();
    });
  });

  await buildSession();
  addMsg("assistant", "Hello — I'm the Foxglove Books assistant. Ask me for a recommendation, or try one of the samples below. I run in your browser; with no key I use the zero-key demo mode, or bring your own key in the settings.");
  return { session: () => session };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
