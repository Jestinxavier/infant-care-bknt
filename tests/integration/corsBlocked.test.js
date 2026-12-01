// A request from a site that isn't ours must be refused with 403 — not a 500
// that lands in the error log (scanners hit /v1/graphql etc. from other
// origins all the time). Production mode is needed: development allows any
// origin, so the app is loaded fresh with NODE_ENV=production.
const request = require("supertest");

describe("CORS rejection in production", () => {
  let app;
  let logError;
  const saved = {};

  beforeAll(() => {
    for (const key of ["NODE_ENV", "FRONTEND_URL"]) saved[key] = process.env[key];
    process.env.NODE_ENV = "production";
    process.env.FRONTEND_URL = "https://shop.example";
    jest.isolateModules(() => {
      const errorLogger = require("../../src/utils/errorLogger");
      logError = jest.spyOn(errorLogger, "logError").mockResolvedValue(undefined);
      app = require("../../src/app");
    });
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.restoreAllMocks();
  });

  it("answers 403 for an unknown origin and doesn't log it as a server error", async () => {
    const res = await request(app)
      .post("/v1/graphql")
      .set("Origin", "https://scanner.invalid")
      .send({ query: "{ __typename }" });

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/CORS/);
    expect(logError).not.toHaveBeenCalled();
  });

  it("still allows our own site", async () => {
    const res = await request(app)
      .options("/api/v1/product/all")
      .set("Origin", "https://shop.example")
      .set("Access-Control-Request-Method", "GET");

    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("https://shop.example");
  });
});
