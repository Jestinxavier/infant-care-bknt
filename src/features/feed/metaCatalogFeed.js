/**
 * Meta (Facebook/Instagram) catalogue data feed.
 *
 * GET /api/v1/feeds/meta-catalog.csv
 *
 * Commerce Manager fetches this URL on a schedule so the catalogue always has
 * every live product. Without it the catalogue was a one-off upload, and every
 * product added later showed up as "content IDs not matching" in Events
 * Manager, dragging the catalogue match rate down.
 *
 * Item `id` MUST equal the content_ids the pixel and Conversions API send:
 *   - product with variants → one row per variant, id = variant SKU,
 *     item_group_id = parent SKU (the pixel sends the parent SKU as a
 *     `product_group` when no variant is selected)
 *   - SIMPLE / BUNDLE product → one row, id = product SKU
 * See frontend lib/metaPixel.ts and services/metaConversionService.js.
 */
const Product = require("../../models/Product");
const logger = require("../../utils/logger");
const { resolvePrice } = require("../../utils/pricingUtils");

const CACHE_TTL_MS = 15 * 60 * 1000;
let cache = { body: null, at: 0 };

const BRAND = "Infants Care";
const COLUMNS = [
  "id",
  "item_group_id",
  "title",
  "description",
  "availability",
  "condition",
  "price",
  "sale_price",
  "link",
  "image_link",
  "additional_image_link",
  "brand",
  "product_type",
  "size",
  "color",
  "quantity_to_sell_on_facebook",
];

const siteUrl = () =>
  (process.env.FRONTEND_URL || "https://infantscare.in").replace(/\/+$/, "");

const stripHtml = (s) =>
  String(s || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const csvCell = (v) => {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const money = (n) => `${Number(n).toFixed(2)} INR`;

const isHttpUrl = (u) => typeof u === "string" && /^https?:\/\//i.test(u);

/** Units available, from the new stockObj format or the legacy number. */
const availableUnits = (doc) => {
  if (doc?.stockObj && typeof doc.stockObj.available === "number") {
    return doc.stockObj.isInStock === false ? 0 : doc.stockObj.available;
  }
  return Number(doc?.stock) || 0;
};

/** Case-insensitive lookup in a variant's attributes (Map → plain object when lean). */
const attr = (attributes, ...keys) => {
  if (!attributes) return "";
  const entries =
    attributes instanceof Map
      ? [...attributes.entries()]
      : Object.entries(attributes);
  for (const key of keys) {
    const hit = entries.find(([k]) => k.toLowerCase() === key);
    if (hit && hit[1]) return String(hit[1]);
  }
  return "";
};

function buildRow({ id, groupId, title, description, units, pricing, link, images, category, size, color }) {
  const resolved = resolvePrice(pricing);
  const price = resolved.price;
  if (!id || !(price > 0)) return null;
  const imgs = (images || []).filter(isHttpUrl);
  if (!imgs.length) return null; // Meta rejects items without an image
  const sale =
    resolved.discountPrice && resolved.discountPrice < price
      ? money(resolved.discountPrice)
      : "";
  return {
    id,
    item_group_id: groupId || "",
    title: String(title || "").slice(0, 200),
    description: (description || title || "").slice(0, 9999),
    availability: units > 0 ? "in stock" : "out of stock",
    condition: "new",
    price: money(price),
    sale_price: sale,
    link,
    image_link: imgs[0],
    additional_image_link: imgs.slice(1, 10).join(","),
    brand: BRAND,
    product_type: category || "",
    size,
    color,
    quantity_to_sell_on_facebook: Math.max(0, units),
  };
}

/** Pure: product docs (lean, category populated) → feed rows. */
function buildMetaCatalogRows(products, base = siteUrl()) {
  const rows = [];
  const seen = new Set();
  const push = (row) => {
    if (row && !seen.has(row.id)) {
      seen.add(row.id);
      rows.push(row);
    }
  };

  for (const p of products) {
    const title = p.title || p.name || "";
    const description = stripHtml(p.shortDescription) || stripHtml(p.description);
    const category = p.category?.name || "";
    const productLink = `${base}/product/${p.url_key}`;
    const variants = Array.isArray(p.variants) ? p.variants : [];

    // Keyed on "has variants with SKUs", not product_type: a few SIMPLE
    // products still carry a leftover variant, and the product page then
    // selects it and sends that variant's SKU.
    if (variants.some((v) => v.sku)) {
      for (const v of variants) {
        const size = attr(v.attributes, "size", "age");
        const color = attr(v.attributes, "color", "colour") || v.color || "";
        const label = [size, color].filter(Boolean).join(" / ");
        const vTitle =
          v.name && v.name !== title ? v.name : label ? `${title} - ${label}` : title;
        push(
          buildRow({
            id: v.sku,
            groupId: p.sku,
            title: vTitle,
            description,
            units: availableUnits(v),
            pricing: {
              price: v.price ?? p.price,
              offerPrice: v.offerPrice,
              offerStartAt: v.offerStartAt,
              offerEndAt: v.offerEndAt,
            },
            link: v.url_key ? `${base}/product/${v.url_key}` : productLink,
            images: v.images?.length ? v.images : p.images,
            category,
            size,
            color,
          }),
        );
      }
      continue;
    }

    push(
      buildRow({
        id: p.sku,
        groupId: "",
        title,
        description,
        units: availableUnits(p),
        pricing: {
          price: p.price,
          offerPrice: p.offerPrice,
          offerStartAt: p.offerStartAt,
          offerEndAt: p.offerEndAt,
        },
        link: productLink,
        images: p.images,
        category,
        size: "",
        color: "",
      }),
    );
  }
  return rows;
}

function toCsv(rows) {
  const lines = [COLUMNS.join(",")];
  for (const r of rows) lines.push(COLUMNS.map((c) => csvCell(r[c])).join(","));
  return lines.join("\n") + "\n";
}

const getMetaCatalogFeed = async (req, res) => {
  try {
    if (!cache.body || Date.now() - cache.at > CACHE_TTL_MS) {
      const products = await Product.find({ status: "published" })
        .select(
          "title name sku url_key description shortDescription images price offerPrice offerStartAt offerEndAt stock stockObj product_type variants category",
        )
        .populate("category", "name")
        .lean();
      const rows = buildMetaCatalogRows(products);
      cache = { body: toCsv(rows), at: Date.now() };
      logger.info(`📦 Meta catalogue feed rebuilt: ${rows.length} items`);
    }
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Cache-Control", "public, max-age=900");
    res.status(200).send(cache.body);
  } catch (error) {
    logger.error("❌ Meta catalogue feed failed:", error);
    res.status(500).json({ success: false, message: "Feed unavailable" });
  }
};

module.exports = { getMetaCatalogFeed, buildMetaCatalogRows, toCsv };
