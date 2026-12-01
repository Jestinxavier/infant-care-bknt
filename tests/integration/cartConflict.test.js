// Two requests for the same cart can overlap, so the second save is rejected
// with a VersionError. That used to reach the shopper as a failed request and
// the error log as a 500. Reading the cart and setting a quantity are safe to
// repeat, so they now reload the cart and retry once.
const request = require("supertest");
const mongoose = require("mongoose");
const app = require("../../src/app");
const Cart = require("../../src/models/Cart");
const Category = require("../../src/models/Category");
const Product = require("../../src/models/Product");
const errorLogger = require("../../src/utils/errorLogger");
const { generateCartId } = require("../../src/utils/cartIdGenerator");

const BASE = "/api/v1/cart";
let counter = 0;

const createProduct = async () => {
  const token = `conflict-${Date.now()}-${counter++}`;
  const category = await Category.create({ name: `Cat ${token}`, code: `cat-${token}`, isActive: true });
  return Product.create({
    title: `Product ${token}`,
    category: category._id,
    url_key: `product-${token}`,
    sku: `SKU-${token}`.toUpperCase(),
    status: "published",
    product_type: "SIMPLE",
    price: 500,
    stock: 20,
    stockObj: { available: 20, isInStock: true },
    images: ["https://example.com/p.jpg"],
  });
};

/** Make the next cart save fail the way a concurrent save does. */
const failNextCartSave = () => {
  const realSave = Cart.prototype.save;
  return jest.spyOn(Cart.prototype, "save").mockImplementationOnce(function () {
    return Promise.reject(new mongoose.Error.VersionError(this, this.__v, ["items"]));
  }).mockImplementation(function (...args) {
    return realSave.apply(this, args);
  });
};

describe("Cart save conflicts are retried once", () => {
  let logError;
  let cart;
  let sku;

  beforeEach(async () => {
    logError = jest.spyOn(errorLogger, "logError").mockResolvedValue(undefined);
    const product = await createProduct();
    cart = await Cart.create({ cartId: generateCartId(), status: "active", items: [] });
    const added = await request(app)
      .post(`${BASE}/add-item`)
      .set("x-cart-id", cart.cartId)
      .send({ item: { productId: product._id.toString(), quantity: 2 } });
    expect(added.status).toBe(200);
    sku = added.body.cart.items[0].skuSnapshot;
  });

  afterEach(() => jest.restoreAllMocks());

  it("update-item still succeeds and saves the new quantity", async () => {
    const save = failNextCartSave();
    const res = await request(app)
      .patch(`${BASE}/update-item`)
      .set("x-cart-id", cart.cartId)
      .send({ sku, changes: { quantity: 3 } });

    expect(res.status).toBe(200);
    expect(res.body.cart.items[0].quantity).toBe(3);
    expect(save).toHaveBeenCalledTimes(2); // failed once, retried once
    expect((await Cart.findById(cart._id)).items[0].quantity).toBe(3);
    expect(logError).not.toHaveBeenCalled();
  });

  it("reading the cart still succeeds", async () => {
    failNextCartSave();
    const res = await request(app).post(`${BASE}/get`).set("x-cart-id", cart.cartId);
    expect(res.status).toBe(200);
    expect(res.body.cart.items).toHaveLength(1);
    expect(logError).not.toHaveBeenCalled();
  });

  it("add-item adds exactly once (no doubled quantity) after a conflict", async () => {
    const other = await createProduct();
    failNextCartSave();
    const res = await request(app)
      .post(`${BASE}/add-item`)
      .set("x-cart-id", cart.cartId)
      .send({ item: { productId: other._id.toString(), quantity: 1 } });

    expect(res.status).toBe(200);
    const saved = await Cart.findById(cart._id);
    const line = saved.items.find((i) => String(i.productId) === String(other._id));
    expect(line.quantity).toBe(1);
    expect(saved.items).toHaveLength(2);
    expect(logError).not.toHaveBeenCalled();
  });

  it("gives up after one retry (no loop) if the conflict keeps happening", async () => {
    jest.spyOn(Cart.prototype, "save").mockImplementation(function () {
      return Promise.reject(new mongoose.Error.VersionError(this, this.__v, ["items"]));
    });
    const res = await request(app)
      .patch(`${BASE}/update-item`)
      .set("x-cart-id", cart.cartId)
      .send({ sku, changes: { quantity: 4 } });
    expect(res.status).toBe(500);
    expect(Cart.prototype.save).toHaveBeenCalledTimes(2);
  });
});
