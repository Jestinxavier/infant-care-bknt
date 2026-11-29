const request = require("supertest");
const mongoose = require("mongoose");
const app = require("../../src/app");
const Product = require("../../src/models/Product");
const Homepage = require("../../src/models/Homepage");

const configurable = (title, available) =>
  Product.create({
    title,
    category: new mongoose.Types.ObjectId(),
    status: "published",
    product_type: "CONFIGURABLE",
    // Product-level stockObj left at its default (isInStock: true) — as on
    // real configurable products, whose stock lives on the variants.
    variants: [
      {
        id: `v-${title}`,
        sku: `SKU-${title}-${Date.now()}`.toUpperCase().replace(/\s/g, ""),
        price: 300,
        stock: available,
        stockObj: { available, isInStock: available > 0 },
      },
    ],
  });

describe("Homepage hand-picked product widgets hide sold-out products", () => {
  beforeEach(async () => {
    await Homepage.deleteMany({});
  });

  it("filters both product sliders and editor's picks", async () => {
    const inStock = await configurable("Picked In Stock", 5);
    const soldOut = await configurable("Picked Sold Out", 0);
    const items = [inStock, soldOut].map((p) => ({ _id: String(p._id), title: p.title }));

    await Homepage.create([
      { block_type: "productSlider", enabled: true, order: 1, title: "Slider", content: items },
      { block_type: "editorPicks", enabled: true, order: 2, title: "Picks", content: items },
    ]);

    const res = await request(app).get("/api/v1/homepage");
    expect(res.status).toBe(200);
    const byType = Object.fromEntries(res.body.data.map((w) => [w.block_type, w]));
    expect(byType.productSlider.content.map((i) => i.title)).toEqual(["Picked In Stock"]);
    // Editor's picks used to skip the stock check entirely.
    expect(byType.editorPicks.content.map((i) => i.title)).toEqual(["Picked In Stock"]);
  });
});

describe("Editor's Picks in categories mode", () => {
  const Category = require("../../src/models/Category");

  beforeEach(async () => {
    await Homepage.deleteMany({});
  });

  it("keeps the picked order, drops deleted/inactive categories, and uses the current image", async () => {
    const tag = `${Date.now()}`;
    const [rompers, towels, hidden] = await Category.create([
      { name: "Rompers", code: `rompers-${tag}`, slug: `rompers-${tag}`, isActive: true, image: "new-rompers.jpg" },
      { name: "Towels", code: `towels-${tag}`, slug: `towels-${tag}`, isActive: true },
      { name: "Hidden", code: `hidden-${tag}`, slug: `hidden-${tag}`, isActive: false },
    ]);
    const pick = (c, image) => ({ id: String(c._id), name: c.name, slug: `/category/${c.slug}`, image });

    await Homepage.create({
      block_type: "editorPicks",
      enabled: true,
      order: 1,
      title: "Shop by category",
      pickType: "categories",
      content: [],
      categoryPicks: [
        pick(towels, "towels-saved.jpg"),
        { id: String(new mongoose.Types.ObjectId()), name: "Deleted", slug: "/category/gone", image: "x.jpg" },
        pick(hidden, "hidden.jpg"),
        pick(rompers, "old-rompers.jpg"),
      ],
    });

    const res = await request(app).get("/api/v1/homepage");
    expect(res.status).toBe(200);
    const block = res.body.data.find((w) => w.block_type === "editorPicks");
    expect(block.pickType).toBe("categories");
    // Admin's order kept; deleted and inactive categories dropped.
    expect(block.categoryPicks.map((c) => c.name)).toEqual(["Towels", "Rompers"]);
    // Current cover image wins; the saved copy is the fallback.
    expect(block.categoryPicks[0].image).toBe("towels-saved.jpg");
    expect(block.categoryPicks[1].image).toBe("new-rompers.jpg");
    expect(block.categoryPicks[1].slug).toBe(`/category/${rompers.slug}`);
  });
});
