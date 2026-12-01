/**
 * Address details sent by the browser at checkout, minus any identity or
 * bookkeeping fields. The server decides who owns an address and gives it its
 * own id — never the request.
 *
 * Why: the storefront sends the whole address form for a new address,
 * including empty `_id: ""` and `userId: ""`. Spread after the real userId
 * (`new Address({ userId, ...newAddress })`), the empty userId overwrote it
 * and the save failed ("Cast to ObjectId failed for value ''"), so signed-in
 * customers entering a new address at checkout couldn't place an order.
 */
const SERVER_OWNED_FIELDS = ["_id", "id", "userId", "__v", "createdAt", "updatedAt"];

const toAddressFields = (input) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const fields = { ...input };
  SERVER_OWNED_FIELDS.forEach((key) => delete fields[key]);
  return fields;
};

module.exports = { toAddressFields };
