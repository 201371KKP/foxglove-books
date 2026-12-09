// Foxglove Books — action bridge.
// Serves this site's shared read actions to other agentic websites.
// Speaks two protocols, both implemented here in original code:
//  - the open nsdeploy-actions-v1 bridge protocol (ready/connect over a
//    MessageChannel, then catalog/execute requests), so any conforming
//    caller — including the official runtime — can use the shared reads;
//  - this project's own foxglove-bridge-call protocol, which the site's
//    own runtime uses for peer reads.
// Only read actions are served here. Writes and irreversible actions are
// never exposed through the bridge; a booking is confirmed by the visitor
// in a top-level window on this site.
// Written for this site; not copied from any other project.

const PROTOCOL = "nsdeploy-actions-v1";

// --- registry -------------------------------------------------------
const registry = new Map();

function register(definition) {
  if (!definition || typeof definition.name !== "string" || typeof definition.execute !== "function") {
    throw new Error("bridge action definition needs a name and an execute function");
  }
  registry.set(definition.name, definition);
}

// --- minimal JSON Schema validation: required fields + basic types ---
function validateArgs(schema, args) {
  const props = (schema && schema.properties) || {};
  const required = (schema && schema.required) || [];
  if (args == null || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  for (const key of required) {
    if (args[key] === undefined || args[key] === null || args[key] === "") return `missing required argument: ${key}`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = props[key];
    if (!prop) return `unknown argument: ${key}`;
    if (prop.type === "string" && typeof value !== "string") return `argument ${key} must be a string`;
    if (prop.type === "integer" && !Number.isInteger(value)) return `argument ${key} must be an integer`;
    if (prop.type === "number" && typeof value !== "number") return `argument ${key} must be a number`;
  }
  return null;
}

// --- official nsdeploy-actions-v1 protocol --------------------------
async function serveOfficialProtocol() {
  const base = new URL("./", location.href).href.replace(/\/$/, "");
  const res = await fetch(`${base}/agent-manifest.json`);
  if (!res.ok) throw new Error("Cannot load action manifest.");
  const manifest = await res.json();
  const networkName = manifest.networks && manifest.networks[0] && manifest.networks[0].name;
  if (!networkName) throw new Error("Bridge manifest names no network.");
  if (!manifest.actions || manifest.actions.version !== 1) throw new Error("Unsupported action protocol.");
  const modulePath = manifest.actions.module;
  if (modulePath) {
    const module = await import(new URL(modulePath, `${base}/`).href);
    if (typeof module.registerActions !== "function") throw new Error("Action modules must export registerActions.");
    await module.registerActions({ register });
  }

  const peer = window.opener || (window.parent !== window ? window.parent : null);
  if (!peer) {
    document.body.append("Open this page through an agent action.");
    return;
  }
  let connected = false;
  const ready = () => {
    if (!connected) peer.postMessage({ protocol: PROTOCOL, type: "ready" }, "*");
  };
  const interval = setInterval(ready, 250);
  ready();
  window.addEventListener("pagehide", () => clearInterval(interval), { once: true });
  window.addEventListener("message", (event) => {
    if (connected || event.source !== peer || event.origin === "null" ||
        event.data?.protocol !== PROTOCOL || event.data?.type !== "connect" ||
        event.ports.length !== 1) return;
    connected = true;
    clearInterval(interval);
    const caller = event.origin;
    const allowed = [...registry.values()].filter(
      (e) => e.availability !== "local-only" && (e.callerOrigins.includes(caller) || e.callerOrigins.includes("*")));
    const port = event.ports[0];
    const seen = new Set();
    let busy = false;
    port.onmessage = async ({ data }) => {
      const id = data?.id;
      if (!Number.isSafeInteger(id)) return;
      try {
        if (data.type === "catalog") {
          const value = allowed.map((e) => {
            const item = { name: e.name, description: e.description, inputSchema: e.inputSchema, effect: e.effect, availability: e.availability };
            if (e.outputSchema !== undefined) item.outputSchema = e.outputSchema;
            return item;
          });
          port.postMessage({ id, ok: true, value });
          return;
        }
        if (data.type !== "execute" || busy) throw new Error("Invalid or concurrent action request.");
        const entry = allowed.find((e) => e.name === data.name);
        if (!entry) throw new Error("Action is not exposed to this caller.");
        if (entry.effect !== "read" || entry.availability === "top-level") {
          if (window.top !== window || !window.opener) throw new Error("This action requires its own confirmation window.");
        }
        if (typeof data.requestId !== "string" || data.requestId.length > 200 || seen.has(data.requestId)) {
          throw new Error("Invalid or repeated request ID.");
        }
        const argError = validateArgs(entry.inputSchema, data.args);
        if (argError) throw new Error(argError);
        busy = true;
        try {
          seen.add(data.requestId);
          const value = await entry.execute(data.args || {}, { requestId: data.requestId, callerOrigin: caller });
          port.postMessage({ id, ok: true, value });
        } finally {
          busy = false;
        }
      } catch (error) {
        port.postMessage({ id, ok: false, error: String(error.message || error) });
      }
    };
    port.start();
  });
}

// --- this project's own protocol (used by the site's own runtime) ---
function serveFoxgloveProtocol(bridgeReady) {
  window.addEventListener("message", async (ev) => {
    const d = ev.data || {};
    if (d.type !== "foxglove-bridge-call" || !d.id) return;
    await bridgeReady;
    const entry = registry.get(d.action);
    let result;
    if (!entry || entry.effect !== "read") {
      result = { status: "failed", ok: false, reason: `Action ${d.action} is not shared with other sites.` };
    } else {
      try {
        const argError = validateArgs(entry.inputSchema, d.args || {});
        if (argError) throw new Error(argError);
        const value = await entry.execute(d.args || {});
        result = { status: "succeeded", ok: true, result: value };
      } catch (e) {
        result = { status: "unknown", ok: false, reason: `The action threw an error and its outcome is unknown: ${e.message}` };
      }
    }
    ev.source.postMessage({ type: "foxglove-bridge-result", id: d.id, result }, ev.origin);
  });
}

const bridgeReady = serveOfficialProtocol().catch((error) => {
  document.body.textContent = `Action bridge error: ${error.message}`;
});
serveFoxgloveProtocol(bridgeReady);
