// Netlify serverless function — runs privately on Netlify's servers
// Your Square token never gets exposed to the browser

const SQUARE_TOKEN = process.env.SQUARE_ACCESS_TOKEN;
const SQUARE_BASE  = "https://connect.squareup.com/v2";

// Map subcategory names to main categories
const CATEGORY_MAP = {
  // Items filed in Square under just the main category name
  "Hunter":      "Hunter",
  "Western":     "Western",
  "Saddleseat":  "Saddleseat",
  "Specialty":   "Specialty",
  "Accessories": "Accessories",
  "Tack":        "Tack",

  // Hunter
  "Hunt Coats":         "Hunter",
  "Hunt Boots":         "Hunter",
  "Breeches":           "Hunter",
  "Hunt Caps & Helmets":"Hunter",

  // Saddleseat — note Shirts & Dickies and Hats appear in multiple
  "Full Suits":         "Saddleseat",
  "Day Coats":          "Saddleseat",
  "Jods":               "Saddleseat",
  "Boots":              "Saddleseat",
  "Vests":              "Saddleseat",
  "Ties":               "Saddleseat",

  // Western
  "Western Pleasure Jackets": "Western",
  "Horsemanship Tops":        "Western",
  "Chaps":                    "Western",
  "Ranch":                    "Western",
  "Pants":                    "Western",
  "Complete Sets":            "Western",
  "Pads":                     "Western",

  // Specialty
  "Shadbellies":             "Specialty",
  "Top Hats":                "Specialty",
  "Stock Ties":              "Specialty",
  "Arabian Native Costume":  "Specialty",

  // Accessories
  "Hair Accessories":  "Accessories",
  "Brooches & Pins":   "Accessories",

  // Tack
  "Western Saddles":      "Tack",
  "Hunt Saddles":         "Tack",
  "Cutback Saddles":      "Tack",
  "Bridles & Headstalls": "Tack",
  "Bits":                 "Tack",
};

// Shared subcats (Hats, Shirts & Dickies, Miscellaneous appear in multiple)
// We'll use context/item name to determine parent — default mappings below
const SHARED_SUBCATS = {
  "Hats": "Western",           // default — most hats are western/saddleseat
  "Shirts & Dickies": "Hunter", // default — will check item names
  "Miscellaneous": "Accessories",
};

// Main category display order
const MAIN_CAT_ORDER = [
  "Hunter", "Western", "Saddleseat", "Specialty", "Accessories", "Tack"
];

async function squareFetch(path) {
  const res = await fetch(`${SQUARE_BASE}${path}`, {
    headers: {
      "Authorization": `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": "2024-01-17",
      "Content-Type": "application/json"
    }
  });
  return res.json();
}

// Square returns the catalog in pages of up to 100. Keep going until the last
// page, otherwise anything past the first 100 items or photos goes missing.
async function listAll(type) {
  const objects = [];
  let cursor = "";
  do {
    const page = await squareFetch(`/catalog/list?types=${type}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (page.errors) throw new Error(page.errors[0].detail || page.errors[0].code);
    objects.push(...(page.objects || []));
    cursor = page.cursor || "";
  } while (cursor);
  return objects;
}

// Shared with uploader.js so both agree on where a category appears
exports.CATEGORY_MAP = CATEGORY_MAP;
exports.SHARED_SUBCATS = SHARED_SUBCATS;

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json"
  };

  try {
    // 1. Get all catalog items
    const items = await listAll("ITEM");

    // 2. Get all catalog images
    const images = {};
    (await listAll("IMAGE")).forEach(img => {
      images[img.id] = img.image_data?.url || "";
    });

    // 3. Get inventory counts
    const itemVariationIds = [];
    items.forEach(item => {
      (item.item_data?.variations || []).forEach(v => {
        itemVariationIds.push(v.id);
      });
    });

    let inventory = {};
    if (itemVariationIds.length > 0) {
      const invRes = await fetch(`${SQUARE_BASE}/inventory/counts/batch-retrieve`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${SQUARE_TOKEN}`,
          "Square-Version": "2024-01-17",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ catalog_object_ids: itemVariationIds })
      });
      const invData = await invRes.json();
      (invData.counts || []).forEach(c => {
        inventory[c.catalog_object_id] = parseInt(c.quantity || "0");
      });
    }

    // 4. Get categories from Square
    const squareCategories = {};
    (await listAll("CATEGORY")).forEach(cat => {
      squareCategories[cat.id] = cat.category_data?.name || "";
    });

    // 5. Build clean product list with main category mapping
    const products = items.map(item => {
      const d = item.item_data || {};
      const variation = (d.variations || [])[0] || {};
      const vd = variation.item_variation_data || {};
      const price = vd.price_money?.amount || 0;
      const variationId = variation.id || "";
      const qty = inventory[variationId] ?? 1;

      // Get image
      const imageId = (d.image_ids || [])[0] || "";
      const imageUrl = images[imageId] || "";

      // Get subcategory from Square
      const catId = (d.categories || [])[0]?.id || "";
      const subCategory = squareCategories[catId] || "Uncategorized";

      // Map to main category
      let mainCategory = CATEGORY_MAP[subCategory] || SHARED_SUBCATS[subCategory] || "Other";

      // Smart mapping for shared subcats using item name
      const nameLower = (d.name || "").toLowerCase();
      if (subCategory === "Shirts & Dickies") {
        if (nameLower.includes("saddleseat") || nameLower.includes("dickie")) {
          mainCategory = "Saddleseat";
        } else {
          mainCategory = "Hunter";
        }
      }
      if (subCategory === "Hats") {
        if (nameLower.includes("homburg") || nameLower.includes("derby") ||
            nameLower.includes("top hat") || nameLower.includes("saddleseat")) {
          mainCategory = "Saddleseat";
        } else {
          mainCategory = "Western";
        }
      }

      // Build Square product URL
      const slug = (d.name || "product").toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .trim();

      return {
        id: item.id,
        variationId,
        name: d.name || "Unknown Item",
        description: d.description || "",
        price: price / 100,
        priceFormatted: price > 0 ? `$${(price / 100).toFixed(0)}` : "Contact for price",
        subCategory,
        mainCategory,
        imageUrl,
        quantity: qty,
        inStock: qty > 0,
        squareUrl: `https://mainringbling.square.site/product/${slug}/${item.id}`,
      };
    });

    // Sort by main category order, then subcategory, then name
    products.sort((a, b) => {
      const aIdx = MAIN_CAT_ORDER.indexOf(a.mainCategory);
      const bIdx = MAIN_CAT_ORDER.indexOf(b.mainCategory);
      if (aIdx !== bIdx) return (aIdx === -1 ? 99 : aIdx) - (bIdx === -1 ? 99 : bIdx);
      if (a.subCategory !== b.subCategory) return a.subCategory.localeCompare(b.subCategory);
      return a.name.localeCompare(b.name);
    });

    // Build category structure for two-level filter
    const categoryStructure = {};
    MAIN_CAT_ORDER.forEach(main => { categoryStructure[main] = new Set(); });
    products.forEach(p => {
      if (!categoryStructure[p.mainCategory]) {
        categoryStructure[p.mainCategory] = new Set();
      }
      // No "Western" button inside Western: those items show under "All Western"
      if (p.subCategory !== p.mainCategory) categoryStructure[p.mainCategory].add(p.subCategory);
    });

    // Convert Sets to arrays
    const categoryTree = {};
    Object.entries(categoryStructure).forEach(([main, subs]) => {
      if (products.some(p => p.mainCategory === main)) {
        categoryTree[main] = [...subs].sort();
      }
    });

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ products, categoryTree })
    };

  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message })
    };
  }
};
