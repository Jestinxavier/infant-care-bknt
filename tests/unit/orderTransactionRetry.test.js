const { MongoServerError } = require("mongodb");
const { isRetryableTransactionError } = require("../../src/controllers/Order/orderController");

describe("isRetryableTransactionError (order transaction retry)", () => {
  it("retries a write conflict that MongoDB labels TransientTransactionError", () => {
    // What production logged: code 112 "Write conflict during plan execution".
    const conflict = new MongoServerError({
      message: "Write conflict during plan execution and yielding is disabled.",
      code: 112,
      codeName: "WriteConflict",
      errorLabels: ["TransientTransactionError"],
    });
    expect(isRetryableTransactionError(conflict)).toBe(true);
  });

  it("does not retry other database errors (e.g. a commit whose result is unknown)", () => {
    const unknownCommit = new MongoServerError({
      message: "commit result unknown",
      code: 50,
      errorLabels: ["UnknownTransactionCommitResult"],
    });
    expect(isRetryableTransactionError(unknownCommit)).toBe(false);
    expect(isRetryableTransactionError(new MongoServerError({ message: "dup", code: 11000 }))).toBe(false);
  });

  it("does not retry our own business errors or plain errors", () => {
    expect(isRetryableTransactionError({ code: "OUT_OF_STOCK", message: "Insufficient stock" })).toBe(false);
    expect(isRetryableTransactionError(new Error("boom"))).toBe(false);
    expect(isRetryableTransactionError(undefined)).toBe(false);
  });
});
