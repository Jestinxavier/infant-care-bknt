const {
  buildMetaCatalogRows,
  toCsv,
} = require("../../src/features/feed/metaCatalogFeed");

const BASE = "https://shop.test";
const IMG = "https://media.test/a.webp";

describe("buildMetaCatalogRows", () => {
  it("lists each variant by its own SKU, grouped under the parent SKU", () => {
    const rows = buildMetaCatalogRows(
      [
        {
          title: "Jhabla",
          sku: "JHAB-1",
          url_key: "jhabla",
          product_type: "CONFIGURABLE",
          images: [IMG],
          category: { name: "Jhablas" },
          variants: [
            {
              sku: "JHAB-1-36M",
              url_key: "jhabla-36m",
              price: 300,
              stockObj: { available: 2, isInStock: true },
              attributes: { size: "36M" },
            },
            {
              sku: "JHAB-1-12M",
              price: 300,
              offerPrice: 250,
              stockObj: { available: 0, isInStock: true },
              attributes: { Size: "12M" },
            },
          ],
        },
      ],
      BASE,
    );

    expect(rows.map((r) => r.id)).toEqual(["JHAB-1-36M", "JHAB-1-12M"]);
    expect(rows.every((r) => r.item_group_id === "JHAB-1")).toBe(true);
    expect(rows[0]).toMatchObject({
      title: "Jhabla - 36M",
      availability: "in stock",
      price: "300.00 INR",
      sale_price: "",
      link: `${BASE}/product/jhabla-36m`,
      image_link: IMG,
      size: "36M",
      product_type: "Jhablas",
    });
    // Falls back to the parent link; active offer becomes sale_price.
    expect(rows[1]).toMatchObject({
      availability: "out of stock",
      sale_price: "250.00 INR",
      link: `${BASE}/product/jhabla`,
      size: "12M",
    });
  });

  it("lists simple products by their SKU and skips unusable items", () => {
    const rows = buildMetaCatalogRows(
      [
        { title: "Towel", sku: "TOWE-1", url_key: "towel", product_type: "SIMPLE", price: 360, offerPrice: 305, stockObj: { available: 4, isInStock: true }, images: [IMG], description: "<p>Soft &nbsp;towel</p>" },
        { title: "No image", sku: "X-1", url_key: "x", product_type: "SIMPLE", price: 100, images: [] },
        { title: "No price", sku: "X-2", url_key: "y", product_type: "SIMPLE", price: 0, images: [IMG] },
        { title: "No SKU", url_key: "z", product_type: "SIMPLE", price: 100, images: [IMG] },
        { title: "Dupe", sku: "TOWE-1", url_key: "dupe", product_type: "SIMPLE", price: 100, images: [IMG] },
      ],
      BASE,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "TOWE-1",
      item_group_id: "",
      description: "Soft towel",
      price: "360.00 INR",
      sale_price: "305.00 INR",
      quantity_to_sell_on_facebook: 4,
    });
  });

  it("quotes CSV cells that contain commas, quotes or newlines", () => {
    const csv = toCsv([{ id: "A", title: 'Cap, "soft"', description: "a\nb" }]);
    const [header, line] = csv.trim().split("\n").slice(0, 2);
    expect(header.startsWith("id,item_group_id,title,description")).toBe(true);
    expect(line).toBe('A,,"Cap, ""soft""","a');
  });
});
