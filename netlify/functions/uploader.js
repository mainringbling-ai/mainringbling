// Main Ring Bling bulk uploader: private server side.
// Needs these Netlify environment variables:
//   SQUARE_ACCESS_TOKEN  already set (catalog.js uses it)
//   ADMIN_EMAILS         comma-separated emails allowed to use the uploader
//   ANTHROPIC_API_KEY    optional, turns on AI drafting
const crypto = require("crypto");
const { CATEGORY_MAP, SHARED_SUBCATS } = require("./catalog.js");

const SQUARE_BASE = process.env.SQUARE_BASE_URL || "https://connect.squareup.com/v2";
const ANTHROPIC_BASE = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
const AI_MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = s => crypto.createHash("sha256").update(s).digest("hex").slice(0, 40);
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function square(path, { method = "GET", json, form } = {}) {
  for (let attempt = 0; ; attempt++) {
    const headers = {
      Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`,
      "Square-Version": "2024-01-17", // same version as catalog.js
      Accept: "application/json",
    };
    if (json) headers["Content-Type"] = "application/json";
    const res = await fetch(SQUARE_BASE + path, { method, headers, body: form ? form() : json && JSON.stringify(json) });
    // Square rejects overlapping catalog writes with 429, so wait and retry
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(500 * 2 ** attempt); continue; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.errors) {
      const e = (data.errors || [])[0] || {};
      throw new UserError(`Square: ${e.detail || e.code || `error ${res.status}`}`, 502);
    }
    return data;
  }
}

async function listAll(type) {
  const out = [];
  let cursor = "";
  do {
    const d = await square(`/catalog/list?types=${type}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    out.push(...(d.objects || []));
    cursor = d.cursor || "";
  } while (cursor);
  return out;
}

async function setup() {
  const [cats, taxes, items, loc] = await Promise.all([
    listAll("CATEGORY"), listAll("TAX"), listAll("ITEM"), square("/locations"),
  ]);
  // Tick a tax by default when most existing items already use it
  const taxed = {};
  items.forEach(i => (i.item_data?.tax_ids || []).forEach(t => { taxed[t] = (taxed[t] || 0) + 1; }));
  return {
    categories: cats.map(c => {
      const name = c.category_data?.name || "";
      return { id: c.id, name, main: CATEGORY_MAP[name] || SHARED_SUBCATS[name] || "Other" };
    }).filter(c => c.name).sort((a, b) => a.name.localeCompare(b.name)),
    locations: (loc.locations || []).filter(l => l.status === "ACTIVE").map(l => ({ id: l.id, name: l.name })),
    taxes: taxes.filter(t => t.tax_data?.enabled !== false).map(t => ({
      id: t.id, name: t.tax_data?.name || "Tax", percentage: t.tax_data?.percentage || "",
      usual: items.length > 0 && (taxed[t.id] || 0) > items.length / 2,
    })),
    existingNames: items.map(i => i.item_data?.name || "").filter(Boolean),
    ai: Boolean(process.env.ANTHROPIC_API_KEY),
  };
}

async function photo({ key, name, data }) {
  if (!key || !data) throw new UserError("Photo is missing.");
  const buf = Buffer.from(data, "base64");
  if (buf.length > MAX_IMAGE_BYTES) throw new UserError("Photo is too large.");
  if (!(buf[0] === 0xff && buf[1] === 0xd8)) throw new UserError("Photo must be a JPEG.");
  const request = {
    idempotency_key: hash(`photo:${key}:${name}`),
    image: { id: "#photo", type: "IMAGE", image_data: { name: String(name || "Photo").slice(0, 200), caption: String(name || "").slice(0, 200) } },
  };
  const d = await square("/catalog/images", {
    method: "POST",
    form: () => {
      const f = new FormData();
      f.append("request", new Blob([JSON.stringify(request)], { type: "application/json" }));
      f.append("file", new Blob([buf], { type: "image/jpeg" }), "photo.jpg");
      return f;
    },
  });
  return { imageId: d.image.id };
}

async function publish(p) {
  const name = String(p.name || "").trim();
  const cents = Math.round(Number(p.price) * 100);
  const quantity = Number(p.quantity);
  if (!name) throw new UserError("Title is required.");
  if (!(cents > 0)) throw new UserError("Price must be more than $0.");
  if (!Number.isInteger(quantity) || quantity < 1) throw new UserError("Quantity must be 1 or more.");
  if (!p.sku || !p.locationId || !p.categoryId) throw new UserError("Category, location and SKU are required.");
  if (!Array.isArray(p.imageIds) || !p.imageIds.length) throw new UserError("At least one photo is required.");

  // If an earlier try got through but the reply was lost, reuse that item
  const found = await square("/catalog/search", {
    method: "POST",
    json: { object_types: ["ITEM_VARIATION"], query: { exact_query: { attribute_name: "sku", attribute_value: p.sku } } },
  });
  let itemId, variationId;
  const prior = (found.objects || [])[0];
  if (prior) {
    variationId = prior.id;
    itemId = prior.item_variation_data.item_id;
  } else {
    const object = {
      type: "ITEM", id: "#item", present_at_all_locations: true,
      item_data: {
        name: name.slice(0, 512),
        description_html: String(p.description || "").split("\n").filter(l => l.trim()).map(l => `<p>${esc(l.trim())}</p>`).join(""),
        product_type: "REGULAR",
        categories: [{ id: p.categoryId }],
        reporting_category: { id: p.categoryId },
        tax_ids: p.taxIds || [],
        image_ids: p.imageIds,
        variations: [{
          type: "ITEM_VARIATION", id: "#variation", present_at_all_locations: true,
          item_variation_data: {
            item_id: "#item", name: String(p.size || "Regular").slice(0, 255), sku: p.sku,
            pricing_type: "FIXED_PRICING", price_money: { amount: cents, currency: "USD" }, track_inventory: true,
          },
        }],
      },
    };
    const d = await square("/catalog/object", {
      method: "POST", json: { idempotency_key: hash(`item:${p.sku}:${JSON.stringify(object)}`), object },
    });
    itemId = d.catalog_object.id;
    variationId = d.catalog_object.item_data.variations[0].id;
  }

  // Stock count matters: these are one-of-a-kind pieces that must not sell twice
  let stockError = "";
  try {
    await square("/inventory/changes/batch-create", {
      method: "POST",
      json: {
        idempotency_key: hash(`stock:${p.sku}:${quantity}:${p.locationId}`),
        changes: [{
          type: "PHYSICAL_COUNT",
          physical_count: {
            catalog_object_id: variationId, location_id: p.locationId, state: "IN_STOCK",
            quantity: String(quantity), occurred_at: new Date().toISOString(),
          },
        }],
      },
    });
  } catch (e) { stockError = e.message; }
  return { itemId, stockError };
}

async function draft({ images, categories }) {
  if (!process.env.ANTHROPIC_API_KEY) throw new UserError("AI drafting isn't set up.");
  const prompt = `These photos show one piece of equestrian show clothing or tack for sale at Main Ring Bling, a luxury show clothing shop for Arabian horse exhibitors.

Reply with only a JSON object with these string keys:
- "title": under 60 characters: brand (only if a label is readable), color, garment type. No size.
- "description": two plain sentences on what is visible: color, trim, cut, details.
- "category": the best match, copied exactly from this list, or "" if none fits: ${JSON.stringify((categories || []).slice(0, 200))}
- "brand": only if readable on a label, otherwise ""
- "color": main colors
- "hook": one short, elegant opening line for a social post. No emoji, no hashtags.

Never guess size, fabric, condition, price, authenticity or measurements. Leave them out.`;
  const res = await fetch(`${ANTHROPIC_BASE}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: AI_MODEL, max_tokens: 2000,
      messages: [{ role: "user", content: [
        ...(images || []).slice(0, 3).map(data => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } })),
        { type: "text", text: prompt },
      ] }],
    }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new UserError(`AI drafting: ${d.error?.message || res.status}`, 502);
  const text = (d.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  let out;
  try { out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); }
  catch { throw new UserError("AI drafting gave an unreadable answer. Try again.", 502); }
  const clean = {};
  for (const k of ["title", "description", "category", "brand", "color", "hook"]) clean[k] = typeof out[k] === "string" ? out[k].trim() : "";
  if (!(categories || []).includes(clean.category)) clean.category = "";
  return clean;
}

const ACTIONS = { setup, photo, publish, draft };

exports.handler = async (event, context) => {
  const reply = (statusCode, body) => ({
    statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body),
  });
  try {
    if (event.httpMethod !== "POST") throw new UserError("Not allowed.", 405);
    // Netlify verifies the login token and fills in clientContext.user.
    // Being logged in isn't enough: the email must also be on the list.
    const user = context.clientContext && context.clientContext.user;
    if (!user || !user.email) throw new UserError("Please log in.", 401);
    const allowed = (process.env.ADMIN_EMAILS || "").split(",").map(e => e.trim().toLowerCase()).filter(Boolean);
    if (!allowed.length) throw new UserError("ADMIN_EMAILS isn't set in Netlify yet.", 403);
    if (!allowed.includes(user.email.toLowerCase())) throw new UserError("This login isn't allowed to use the uploader.", 403);

    const body = JSON.parse((event.isBase64Encoded ? Buffer.from(event.body, "base64").toString() : event.body) || "{}");
    if (!Object.hasOwn(ACTIONS, body.action)) throw new UserError("Unknown action.");
    return reply(200, await ACTIONS[body.action](body));
  } catch (e) {
    if (!(e instanceof UserError)) console.error(e);
    return reply(e.status || 500, { error: e instanceof UserError ? e.message : "Something went wrong on the server." });
  }
};
