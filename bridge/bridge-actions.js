// Foxglove Books — bridge action module.
// Registers the read actions this site shares with other agentic websites,
// for the action bridge (bridge.js) to serve to callers on the official
// nsdeploy-actions-v1 protocol. Only reads whose data is public page data
// (catalogue, prices, stock, shop state) are shared, and only with
// callerOrigins ["*"], because nothing they return is private: the bridge
// frame has no access to the visitor's basket or reservation, which live
// in the visitor's own page. Writes and irreversible actions are never
// registered here.
// Written for this site; not copied from any other project.

import { loadCatalog, page } from "../js/app.js";

const HANDLERS = {
  search_catalog: (args) => page.searchCatalog(args),
  get_book_details: (args) => page.getBookDetails(args),
  get_shop_state: () => page.getShopState(),
};

// Minimal JSON Schema validation: required fields and basic types.
function validateArgs(action, args) {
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

export async function registerActions(actions) {
  // The bridge page lives in bridge/, so the catalogue sits at ../data/.
  // loadCatalog fetches "./data/catalog.json" relative to the document, so
  // give it a fetch that points at the real file.
  await loadCatalog(() => fetch(new URL("../data/catalog.json", import.meta.url)));
  const res = await fetch(new URL("../actions.json", import.meta.url));
  if (!res.ok) throw new Error("could not load actions.json");
  const doc = await res.json();
  for (const a of doc.actions) {
    if (a.effect !== "read" || a.shared_with_peers !== true) continue;
    const handler = HANDLERS[a.name];
    if (typeof handler !== "function") throw new Error(`no bridge handler for action ${a.name}`);
    actions.register({
      name: a.name,
      description: a.description,
      inputSchema: a.parameters || { type: "object", properties: {}, required: [] },
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      execute: async (args) => {
        const err = validateArgs(a, args || {});
        if (err) throw new Error(err);
        const result = await handler(args || {});
        if (result && result.ok === false) throw new Error(result.reason || "The site refused the action.");
        return result;
      },
    });
  }
}
