// Foxglove Books — site action registry.
// The actions are declared in actions.json (the published contract) and the
// handlers wrap the page's own methods in js/app.js, so the page and the
// assistant always share one implementation of every operation.
// Written for this site; not copied from any other project.

import { page } from "./js/app.js";

const HANDLERS = {
  search_catalog: (args) => page.searchCatalog(args),
  get_book_details: (args) => page.getBookDetails(args),
  get_shop_state: () => page.getShopState(),
  add_to_basket: (args) => page.addToBasket(args),
  set_basket_quantities: (args) => page.setBasketQuantities(args),
  reserve_books: (args) => page.reserveBooks(args),
};

// Read-only check used before an irreversible action. The runtime shows
// its result in the confirmation dialog.
const CHECKS = {
  reserve_books: (args) => page.reserveCheck(args),
};

let registry = null;

export async function loadActions(fetchImpl = fetch) {
  if (registry) return registry;
  const res = await fetchImpl("./actions.json");
  if (!res.ok) throw new Error("could not load actions.json");
  const doc = await res.json();
  registry = doc.actions.map((a) => ({
    ...a,
    handler: HANDLERS[a.name],
    check: CHECKS[a.name] || null,
  }));
  for (const a of registry) {
    if (typeof a.handler !== "function") throw new Error(`no handler for action ${a.name}`);
  }
  return registry;
}

export function getAction(name) {
  return (registry || []).find((a) => a.name === name) || null;
}

export function listActions() {
  return registry || [];
}

// Minimal JSON Schema validation: required fields and basic types.
// Enough to stop a model inventing arguments; the page methods re-check.
export function validateArgs(action, args) {
  const schema = action.parameters || {};
  const props = schema.properties || {};
  const required = schema.required || [];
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

// Runs one site action. Returns { status, ok, result|reason }.
// status "succeeded" means the handler ran; ok false means the site refused
// and nothing changed. A thrown error is reported as "unknown" — the caller
// must not retry a write whose outcome is unknown.
export async function callAction(name, args) {
  const action = getAction(name);
  if (!action) return { status: "failed", ok: false, reason: `Unknown action: ${name}` };
  const err = validateArgs(action, args || {});
  if (err) return { status: "failed", ok: false, reason: err };
  try {
    const result = await action.handler(args || {});
    if (result && result.ok === false) return { status: "succeeded", ok: false, reason: result.reason || "The site refused the action." };
    return { status: "succeeded", ok: true, result };
  } catch (e) {
    return { status: "unknown", ok: false, reason: `The action threw an error and its outcome is unknown: ${e.message}` };
  }
}

export function checkAction(name, args) {
  const action = getAction(name);
  if (!action || !action.check) return null;
  return action.check(args || {});
}
