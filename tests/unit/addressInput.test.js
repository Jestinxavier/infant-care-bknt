const mongoose = require("mongoose");
const Address = require("../../src/models/Address");
const { toAddressFields } = require("../../src/utils/addressInput");

describe("toAddressFields (checkout new-address input)", () => {
  // Exactly what the storefront sends for a signed-in customer typing a new
  // address: the whole form, with empty id fields.
  const browserAddress = {
    _id: "",
    userId: "",
    fullName: "Asha",
    phone: "9876543210",
    houseName: "Rose Villa",
    street: "MG Road",
    city: "Kochi",
    state: "Kerala",
    pincode: "682001",
    country: "India",
    isDefault: false,
  };

  it("drops id/owner fields and keeps the address details", () => {
    const fields = toAddressFields(browserAddress);
    expect(fields).not.toHaveProperty("_id");
    expect(fields).not.toHaveProperty("userId");
    expect(fields).toMatchObject({ fullName: "Asha", city: "Kochi", pincode: "682001" });
  });

  it("builds a valid Address owned by the signed-in user (used to fail with Cast to ObjectId '')", () => {
    const userId = new mongoose.Types.ObjectId();

    // The old code: the browser's empty userId/_id overwrote the real one.
    const broken = new Address({ userId, ...browserAddress });
    expect(broken.validateSync()).toBeDefined();

    const fixed = new Address({ ...toAddressFields(browserAddress), userId });
    expect(fixed.validateSync()).toBeUndefined();
    expect(String(fixed.userId)).toBe(String(userId));
    expect(fixed._id).toBeInstanceOf(mongoose.Types.ObjectId);
  });

  it("can't be used to set someone else's userId or a chosen _id", () => {
    const other = new mongoose.Types.ObjectId();
    const fields = toAddressFields({ ...browserAddress, userId: String(other), _id: String(other) });
    expect(fields.userId).toBeUndefined();
    expect(fields._id).toBeUndefined();
  });

  it("handles missing or malformed input", () => {
    expect(toAddressFields(undefined)).toEqual({});
    expect(toAddressFields("nope")).toEqual({});
    expect(toAddressFields([1, 2])).toEqual({});
  });
});
