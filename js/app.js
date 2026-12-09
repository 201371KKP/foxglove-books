// Foxglove Books — page logic.
// Pure page state and operations. The shop's own buttons and the agent
// runtime call the same methods on `page`, so the page and the assistant
// can never disagree about stock, basket or reservations.
// No code here is copied from any other project; it is written for this site.

let catalog = null;

export async function loadCatalog(fetchImpl = fetch) {
  if (catalog) return catalog;
  const res = await fetchImpl("./data/catalog.json");
  if (!res.ok) throw new Error("could not load catalogue");
  catalog = await res.json();
  return catalog;
}

export function getCatalog() {
  return catalog;
}

function money(n) {
  return `$${n.toFixed(2)}`;
}

function basketLines() {
  const lines = [];
  let total = 0;
  for (const [id, qty] of Object.entries(page.basket)) {
    const book = catalog.books.find((b) => b.id === id);
    if (!book) continue;
    const line = +(book.price * qty).toFixed(2);
    total += line;
    lines.push({ book_id: id, title: book.title, author: book.author, unit_price: book.price, quantity: qty, line_total: line });
  }
  return { lines, total: +total.toFixed(2) };
}

export const page = {
  basket: {},
  reservation: null,
  // Increments on every basket change. The irreversible reservation checks
  // this version so a basket that changed after the visitor reviewed it
  // cannot be reserved at the old total.
  version: 0,

  getShopState() {
    const { lines, total } = basketLines();
    return {
      ok: true,
      shop: catalog.shop,
      basket: lines,
      basket_total: total,
      basket_count: lines.reduce((n, l) => n + l.quantity, 0),
      reservation: page.reservation,
      version: page.version,
    };
  },

  searchCatalog({ query = "", genre, max_price, age } = {}) {
    const tokens = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const scored = catalog.books
      .filter((b) => (!genre || b.genre === genre) && (!age || b.age === age) && (max_price == null || b.price <= max_price))
      .map((b) => {
        const hay = [b.title, b.author, b.genre, b.age, ...(b.mood || []), ...(b.themes || [])].join(" ").toLowerCase();
        let score = 0;
        for (const t of tokens) {
          if (b.title.toLowerCase().includes(t)) score += 5;
          else if (b.author.toLowerCase().includes(t)) score += 4;
          else if (hay.includes(t)) score += 2;
        }
        return { book: b, score };
      })
      .filter((s) => tokens.length === 0 || s.score > 0)
      .sort((a, b) => b.score - a.score || a.book.price - b.book.price)
      .slice(0, 8)
      .map(({ book: b }) => ({ book_id: b.id, title: b.title, author: b.author, genre: b.genre, mood: b.mood, pages: b.pages, price: b.price, stock: b.stock, themes: b.themes }));
    return { ok: true, count: scored.length, results: scored };
  },

  getBookDetails({ book_id }) {
    const b = catalog.books.find((x) => x.id === book_id);
    if (!b) return { ok: false, reason: `No book with id ${book_id} in the catalogue.` };
    return { ok: true, book: b };
  },

  addToBasket({ book_id, quantity = 1 }) {
    const b = catalog.books.find((x) => x.id === book_id);
    if (!b) return { ok: false, reason: `No book with id ${book_id} in the catalogue.` };
    const q = Math.trunc(quantity) || 1;
    if (q < 1) return { ok: false, reason: "Quantity must be at least 1." };
    const have = page.basket[book_id] || 0;
    if (have + q > b.stock) return { ok: false, reason: `Only ${b.stock} copies of "${b.title}" are in stock (${have} already in the basket).` };
    page.basket[book_id] = have + q;
    page.version += 1;
    const { lines, total } = basketLines();
    return { ok: true, basket: lines, basket_total: total, added: { book_id, title: b.title, quantity: q } };
  },

  setBasketQuantities({ book_id, quantity }) {
    const b = catalog.books.find((x) => x.id === book_id);
    if (!b) return { ok: false, reason: `No book with id ${book_id} in the catalogue.` };
    const q = Math.trunc(quantity);
    if (Number.isNaN(q) || q < 0) return { ok: false, reason: "Quantity must be 0 or more." };
    if (q > b.stock) return { ok: false, reason: `Only ${b.stock} copies of "${b.title}" are in stock.` };
    if (q === 0) delete page.basket[book_id];
    else page.basket[book_id] = q;
    page.version += 1;
    const { lines, total } = basketLines();
    return { ok: true, basket: lines, basket_total: total };
  },

  // Read-only check for the irreversible reservation. The runtime shows
  // this summary in the confirmation dialog and passes version/total back.
  reserveCheck({ name, pickup_day }) {
    const { lines, total } = basketLines();
    if (lines.length === 0) return { ok: false, reason: "The basket is empty, so there is nothing to reserve." };
    if (!name || !String(name).trim()) return { ok: false, reason: "A name is needed for the reservation." };
    return { ok: true, summary: { items: lines, total, name: String(name).trim(), pickup_day: pickup_day || "Saturday" }, version: page.version, total };
  },

  reserveBooks({ name, pickup_day, expected_version, expected_total }) {
    const check = page.reserveCheck({ name, pickup_day });
    if (!check.ok) return check;
    if (expected_version != null && expected_version !== page.version) {
      return { ok: false, reason: "The basket changed after the reservation was reviewed. Please review it again." };
    }
    if (expected_total != null && Math.abs(expected_total - check.total) > 0.001) {
      return { ok: false, reason: "The basket total changed after the reservation was reviewed. Please review it again." };
    }
    const code = `FX-${String(Date.now()).slice(-6)}`;
    page.reservation = { code, name: check.summary.name, pickup_day: check.summary.pickup_day, items: check.summary.items, total: check.total, created_at: new Date().toISOString() };
    page.basket = {};
    page.version += 1;
    return { ok: true, reservation: page.reservation };
  },
};

// ---- DOM rendering (browser only; never called from tests) -----------------

export function mountShop(root) {
  const grid = root.querySelector("#catalog-grid");
  const basketEl = root.querySelector("#basket");
  const stateEl = root.querySelector("#shop-state");

  function render() {
    const { books, shop } = catalog;
    grid.innerHTML = books.map((b) => `
      <article class="book" data-id="${b.id}">
        <h3>${escapeHtml(b.title)}</h3>
        <p class="author">${escapeHtml(b.author)}</p>
        <p class="meta">${escapeHtml(b.genre)} · ${b.pages} pages · ${escapeHtml(b.mood.join(", "))}</p>
        <p class="price">${money(b.price)} <span class="stock">${b.stock > 0 ? `${b.stock} in stock` : "out of stock"}</span></p>
        <button class="add-btn" data-book="${b.id}" ${b.stock === 0 ? "disabled" : ""}>Add to basket</button>
      </article>`).join("");
    const { lines, total } = basketLines();
    basketEl.innerHTML = lines.length === 0
      ? "<p>Your basket is empty.</p>"
      : `<ul>${lines.map((l) => `<li>${escapeHtml(l.title)} × ${l.quantity} — ${money(l.line_total)}</li>`).join("")}</ul><p><strong>Total ${money(total)}</strong></p>`;
    stateEl.textContent = `${shop.name} · ${shop.address} · ${shop.hours}`;
    root.querySelectorAll(".add-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const r = page.addToBasket({ book_id: btn.dataset.book, quantity: 1 });
        if (!r.ok) alert(r.reason);
        render();
      });
    });
  }

  render();
  return { render };
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
