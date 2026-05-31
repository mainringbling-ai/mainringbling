// Netlify serverless function — runs privately on Netlify's servers
// Your Square token never gets exposed to the browser

const SQUARE_TOKEN = process.env.SQUARE_ACCESS_TOKEN;
const SQUARE_BASE  = "https://connect.squareup.com/v2";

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

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json"
  };

  try {
    // 1. Get all catalog items
    const catalogData = await squareFetch("/catalog/list?types=ITEM");
    const items = catalogData.objects || [];

    // 2. Get all catalog images
    const imageData = await squareFetch("/catalog/list?types=IMAGE");
    const images = {};
    (imageData.objects || []).forEach(img => {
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

    // 4. Get categories
    const catData = await squareFetch("/catalog/list?types=CATEGORY");
    const categories = {};
    (catData.objects || []).forEach(cat => {
      categories[cat.id] = cat.category_data?.name || "";
    });

    // 5. Build clean product list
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

      // Get category
      const catId = (d.categories || [])[0]?.id || "";
      const category = categories[catId] || "Uncategorized";

      // Build Square product URL
      const slug = d.name?.toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .trim() || "product";

      return {
        id: item.id,
        variationId,
        name: d.name || "Unknown Item",
        description: d.description || "",
        price: price / 100,
        priceFormatted: `$${(price / 100).toFixed(0)}`,
        category,
        imageUrl,
        quantity: qty,
        inStock: qty > 0,
        squareUrl: `https://mainringbling.square.site/product/${slug}/${item.id}`,
      };
    });

    // Sort by category then name
    products.sort((a, b) =>
      a.category.localeCompare(b.category) || a.name.localeCompare(b.name)
    );

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ products, categories: [...new Set(products.map(p => p.category))] })
    };

  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message })
    };
  }
};
