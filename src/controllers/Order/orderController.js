const mongoose = require("mongoose");
const Order = require("../../models/Order");
const Address = require("../../models/Address");
const { toAddressFields } = require("../../utils/addressInput");
const Payment = require("../../models/Payment");
const Product = require("../../models/Product");
const Cart = require("../../models/Cart");
const {
  PAYMENT_METHODS,
  POS_PAYMENT_METHODS,
} = require("../../../resources/constants");
const { consumeCoupon } = require("../../utils/couponValidation");
const bundleService = require("../../features/product/bundle.service");
const { PRODUCT_TYPES } = require("../../features/product/product.model");
const phonepeSDK = require("../../controllers/payment/phonepeSDK");
const razorpaySDK = require("../../controllers/payment/razorpaySDK");
const logger = require("../../utils/logger");
const { releasePreviousAttempt } = require("../../services/paymentReconciler");
const { releaseOrderCoupons } = require("../../utils/orderCouponRelease");
const { backfillLegacyStock } = require("../../utils/legacyStockBackfill");
const { generateOrderId } = require("../../utils/orderId");
const { parseIndianPhone } = require("../../utils/phone");
const { computeCartItemPricing } = require("../../utils/quantityPricingUtils");
const { logError } = require("../../utils/errorLogger");
const {
  invalidateOrderReportCaches,
} = require("../admin/orderCacheInvalidation");
const { buildOrderGst } = require("../../services/gstService");


/**
 * Release (restore) stock for a set of checkout stock updates in one round-trip.
 * Used by the post-commit payment-failure cleanup paths.
 * @param {Array} stockUpdates - entries shaped like the checkout stockUpdates
 */
const releaseStockUpdates = async (stockUpdates) => {
  if (!Array.isArray(stockUpdates) || stockUpdates.length === 0) return;

  const operations = stockUpdates.map((update) => {
    if (update.type === "BUNDLE_CHILD") {
      return {
        updateOne: {
          filter: { sku: update.sku, product_type: PRODUCT_TYPES.SIMPLE },
          update: {
            $inc: {
              "stockObj.available": update.quantity,
              stock: update.quantity,
            },
          },
        },
      };
    }
    if (update.variantId) {
      return {
        updateOne: {
          filter: { _id: update.productId, "variants.id": update.variantId },
          update: {
            $inc: {
              "variants.$.stockObj.available": update.quantity,
              "variants.$.stock": update.quantity,
            },
          },
        },
      };
    }
    return {
      updateOne: {
        filter: { _id: update.productId },
        update: {
          $inc: {
            "stockObj.available": update.quantity,
            stock: update.quantity,
          },
        },
      },
    };
  });

  await Product.bulkWrite(operations, { ordered: true });
};

/**
 * True for a MongoDB transaction error that is safe to retry from the start:
 * the server labels it TransientTransactionError (e.g. a write conflict), so
 * the transaction was rolled back and nothing was saved.
 */
const isRetryableTransactionError = (error) =>
  typeof error?.hasErrorLabel === "function" &&
  error.hasErrorLabel("TransientTransactionError");

/**
 * Create Order with MongoDB Transactions
 * POST /api/v1/orders/create
 */
const createOrder = async (req, res) => {
  const session = await mongoose.startSession();
  let orderId = null;
  let userId = null;
  let paymentMethod = null;
  let cartId = null;

  try {
    const {
      guestInfo,
      items,
      addressId,
      newAddress: rawNewAddress,
      paymentMethod: requestedPaymentMethod,
      cartId: requestedCartId,
      metaContext,
    } = req.body;
    paymentMethod = requestedPaymentMethod;
    cartId = requestedCartId;

    // Authenticated users: always use token identity, never body userId
    // Guests: force null — never accept a userId from an unauthenticated request
    userId = req.user?.id || null;
    const isGuest = !userId;

    // === VALIDATION ===
    if (!items || items.length === 0) {
      return res.status(400).json({
        success: false,
        errorCode: "INVALID_REQUEST",
        message: "Order items are required",
      });
    }

    // Cash/UPI/Card are counter tenders recorded by staff in the POS; an online
    // order with one of them would skip the payment gateway entirely.
    if (POS_PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({
        success: false,
        errorCode: "INVALID_PAYMENT_METHOD",
        message: "This payment method is not available for online orders",
      });
    }

    if (userId && !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        errorCode: "INVALID_USER_ID",
        message: "Invalid User ID format",
      });
    }

    // Guest orders require guestInfo
    if (isGuest) {
      if (!guestInfo?.name || !guestInfo?.email || !guestInfo?.phone) {
        return res.status(400).json({
          success: false,
          errorCode: "GUEST_INFO_REQUIRED",
          message: "Name, email, and phone are required for guest checkout",
        });
      }
      // Basic email validation
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestInfo.email)) {
        return res.status(400).json({
          success: false,
          errorCode: "INVALID_EMAIL",
          message: "Please provide a valid email address",
        });
      }
    }

    // Phones: Indian mobiles only, stored as 10 digits. Saved addresses are
    // used as stored (validated when they were saved); a guest's phone and a
    // newly entered address are checked here.
    let guestPhone = null;
    if (isGuest) {
      const parsed = parseIndianPhone(guestInfo.phone, { required: true });
      if (!parsed.ok) {
        return res.status(400).json({ success: false, errorCode: "INVALID_PHONE", message: parsed.message });
      }
      guestPhone = parsed.phone;
    }
    let newAddress = rawNewAddress;
    if (rawNewAddress) {
      const parsed = parseIndianPhone(rawNewAddress.phone, { required: true });
      if (!parsed.ok) {
        return res.status(400).json({ success: false, errorCode: "INVALID_PHONE", message: parsed.message });
      }
      newAddress = { ...rawNewAddress, phone: parsed.phone };
    }

    // === IDEMPOTENCY CHECK (Key-Based) ===
    const idempotencyKey = req.headers["idempotency-key"];

    if (!idempotencyKey) {
      return res.status(400).json({
        success: false,
        errorCode: "MISSING_IDEMPOTENCY_KEY",
        message: "Idempotency-Key header is required",
      });
    }

    // Check if order with this idempotency key already exists
    const existingOrder = await Order.findOne({ idempotencyKey });

    if (existingOrder) {
      logger.info(
        `♻️ Idempotent order creation: Returning existing order ${existingOrder.orderId}`
      );
      return res.status(200).json({
        success: true,
        order: existingOrder,
        idempotent: true,
        message: "Order already exists with this idempotency key",
      });
    }

    // === RETRY AFTER AN UNPAID RAZORPAY ATTEMPT ===
    // Closing the Razorpay popup tells us nothing, so the earlier attempt on
    // this cart still holds its stock and coupon. Ask Razorpay about it first:
    // release it if unpaid; stop if it was paid or a payment is still moving.
    // Any error here keeps the old behaviour (carry on and place the order).
    try {
      const retryCartQuery = isGuest
        ? cartId
          ? { cartId }
          : null
        : { userId, ...(cartId && { cartId }) };
      const retryCart = retryCartQuery
        ? await Cart.findOne(retryCartQuery).select("status orderId").lean()
        : null;
      const previousAttempt = await releasePreviousAttempt(retryCart);
      if (previousAttempt === "paid") {
        return res.status(400).json({
          success: false,
          errorCode: "CART_ALREADY_ORDERED",
          message:
            "Your earlier payment for this cart went through, so the order is already placed. Please check your orders.",
        });
      }
      if (previousAttempt === "in-progress") {
        return res.status(409).json({
          success: false,
          errorCode: "PAYMENT_IN_PROGRESS",
          message:
            "Your earlier payment is still open or being processed. Please wait a minute, then check your orders before trying again.",
        });
      }
    } catch (retryErr) {
      logger.warn("Could not check earlier payment attempt; continuing", {
        message: retryErr.message,
      });
    }

    // === START TRANSACTION ===
    session.startTransaction();

    // Step 1: Load cart without a status filter.
    // Guests: look up by cartId only (no userId). Auth users: prefer cartId if provided.
    // Finding the cart first (regardless of status) lets us return a precise error
    // (ordered / checkout-not-started / expired) instead of a misleading 404.
    let cartQuery;
    if (isGuest) {
      if (!cartId) {
        return res.status(400).json({
          success: false,
          errorCode: "CART_ID_REQUIRED",
          message: "Cart ID is required for guest checkout",
        });
      }
      cartQuery = { cartId };
    } else {
      cartQuery = { userId };
      if (cartId) cartQuery.cartId = cartId;
    }
    const cart = await Cart.findOne(cartQuery).session(session);

    logger.info(
      `🛒 Looking for checkout cart`,
      isGuest ? `[guest] cartId: ${cartId}` : `userId: ${userId}`,
      `Found: ${cart ? `${cart.cartId} (${cart.status})` : "null"}`,
      `Coupons: ${cart ? JSON.stringify(cart.coupons) : "N/A"}`
    );

    if (!cart) {
      await session.abortTransaction();
      return res.status(404).json({
        success: false,
        errorCode: "CART_NOT_FOUND",
        message: "Cart not found",
      });
    }

    // RELAXED VALIDATION: Cart must exist and NOT be ordered
    if (cart.status === "ordered") {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        errorCode: "CART_ALREADY_ORDERED",
        message: "This cart has already been converted to an order",
      });
    }

    // Re-activate an abandoned cart referenced by a returning session (mirrors
    // validateCart): the cart should resume, not 404. Within the transaction the
    // reactivation commits only when the order succeeds; on abort it rolls back.
    if (cart.status === "abandoned") {
      cart.status = "active";
      cart.expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      await cart.save({ session });
    }

    // Cart must currently be in checkout state. "active" means checkout was
    // never started or was reset earlier (e.g. payment failure / expiry) — ask
    // the client to restart checkout rather than pretending the cart vanished.
    if (cart.status === "active") {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        errorCode: "CHECKOUT_NOT_STARTED",
        message: "Checkout was not started for this cart. Please restart checkout.",
      });
    }

    // Check checkout expiry only when set (null/undefined = not yet set, e.g. legacy)
    if (cart.checkoutExpiry != null && cart.checkoutExpiry < new Date()) {
      // Release the cart back to active so the user can restart checkout seamlessly
      await Cart.findByIdAndUpdate(cart._id, {
        $set: {
          status: "active",
          checkoutToken: null,
          checkoutStartedAt: null,
          checkoutExpiry: null,
        },
      }).session(session);
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        errorCode: "CHECKOUT_EXPIRED",
        message: "Checkout session expired. Please restart checkout.",
      });
    }

    // Step 2: Validate stock & build order items
    let subtotal = 0;
    let totalAfterDiscount = 0;
    let totalQuantity = 0;
    const orderItems = [];
    const stockUpdates = [];

    // Batch-fetch every referenced product in one query (within the session)
    // instead of a Product.findById per line item (the checkout N+1).
    const checkoutProductIds = [
      ...new Set(items.map((item) => String(item.productId)).filter(Boolean)),
    ];
    const checkoutProducts = checkoutProductIds.length
      ? await Product.find({ _id: { $in: checkoutProductIds } }).session(session)
      : [];
    const checkoutProductById = new Map(
      checkoutProducts.map((p) => [String(p._id), p])
    );

    for (const item of items) {
      const product = checkoutProductById.get(String(item.productId));

      if (!product) {
        throw {
          code: "PRODUCT_NOT_FOUND",
          productId: item.productId,
          message: `Product not found: ${item.productId}`,
        };
      }

      if (product.status !== "published") {
        throw {
          code: "PRODUCT_NOT_AVAILABLE",
          productId: item.productId,
          message: "This product is no longer available",
        };
      }

      let regularPrice, offerPrice, stock, variantData;
      let bundleChildDeductions = []; // For bundle child stock deductions
      let unitPrice; // Resolved price after quantity tiers (for non-bundles)

      // Handle BUNDLE products (use same logic as cart for offer pricing)
      if (product.product_type === PRODUCT_TYPES.BUNDLE) {
        const pricingResult = computeCartItemPricing(
          product,
          null,
          item.quantity
        );
        regularPrice = pricingResult.originalPrice;
        offerPrice = pricingResult.basePrice;
        unitPrice = pricingResult.unitPrice;

        // Compute bundle availability from children
        const bundleAvailability = await bundleService.getBundleAvailability(
          product.bundle_config
        );
        stock = bundleAvailability.availableQty;

        // Prepare child stock deductions
        bundleChildDeductions = bundleService.calculateBundleStockDeductions(
          product.bundle_config,
          item.quantity
        );
      } else if (item.variantId) {
        variantData = product.variants?.find(
          (v) => v.id === item.variantId || v._id?.toString() === item.variantId
        );

        if (!variantData) {
          throw {
            code: "VARIANT_NOT_FOUND",
            productId: item.productId,
            variantId: item.variantId,
            message: `Variant ${item.variantId} not found`,
          };
        }

        regularPrice = variantData.pricing?.price || variantData.price || 0;
        offerPrice = variantData.pricing?.discountPrice || regularPrice;
        stock = variantData.stockObj?.available ?? variantData.stock ?? 0;

        // Apply quantity-based tiered pricing for variants
        const pricingResult = computeCartItemPricing(
          product,
          variantData,
          item.quantity
        );
        unitPrice = pricingResult.unitPrice;
      } else {
        regularPrice = product.pricing?.price || product.price || 0;
        offerPrice = product.pricing?.discountPrice || regularPrice;
        stock = product.stockObj?.available ?? product.stock ?? 0;

        // Apply quantity-based tiered pricing for simple products
        const pricingResult = computeCartItemPricing(
          product,
          null,
          item.quantity
        );
        unitPrice = pricingResult.unitPrice;
      }

      // Find matching item in cart to get attributes and selectedGiftSku
      let cartItem = cart.items.find((ci) => {
        const ciPid = ci.productId.toString();
        const iPid = item.productId;
        const ciVid = ci.variantId;
        const iVid = item.variantId;
        const ciGift = ci.selectedGiftSku || null;
        const iGift = item.selectedGiftSku ?? null;

        return (
          ciPid === iPid &&
          (ciVid === iVid || (!ciVid && !iVid)) &&
          ciGift === iGift
        );
      });

      // Fallback: match by productId+variantId only (when frontend omits selectedGiftSku)
      // Use when exactly one cart item matches - ensures gift stock is deducted
      if (!cartItem) {
        const matches = cart.items.filter((ci) => {
          const ciPid = ci.productId.toString();
          const iPid = item.productId;
          const ciVid = ci.variantId ?? null;
          const iVid = item.variantId ?? null;
          return ciPid === iPid && ciVid === iVid;
        });
        if (matches.length === 1) cartItem = matches[0];
      }

      const variantAttributes = cartItem ? cartItem.attributesSnapshot : null;
      const selectedGiftSku =
        item.selectedGiftSku ?? (cartItem ? cartItem.selectedGiftSku : null);
      const isFreeGiftCouponItem = cartItem?.isFreeGiftCoupon === true;

      // Validate stock BEFORE atomic update
      if (stock < item.quantity) {
        throw {
          code: "OUT_OF_STOCK",
          productId: item.productId,
          variantId: item.variantId,
          available: stock,
          requested: item.quantity,
          message: `Insufficient stock. Available: ${stock}, Requested: ${item.quantity}`,
        };
      }

      const MAX_ORDER_QTY = 99;
      const itemQuantity = Number(item.quantity);
      if (!Number.isInteger(itemQuantity) || itemQuantity < 1 || itemQuantity > MAX_ORDER_QTY) {
        throw {
          code: "INVALID_QUANTITY",
          message: `Item quantity must be between 1 and ${MAX_ORDER_QTY}`,
        };
      }

      // Free gift coupon items are zero-priced and don't contribute to subtotal
      const effectiveUnitPrice = isFreeGiftCouponItem ? 0 : unitPrice;
      if (!isFreeGiftCouponItem) {
        subtotal += regularPrice * itemQuantity;
        totalAfterDiscount += unitPrice * itemQuantity;
      }
      totalQuantity += itemQuantity;

      orderItems.push({
        productId: product._id,
        variantId: item.variantId || null,
        quantity: itemQuantity,
        price: effectiveUnitPrice,
        regularPrice: isFreeGiftCouponItem ? regularPrice : regularPrice,
        isGift: isFreeGiftCouponItem,
        selectedGiftSku: selectedGiftSku, // Persist gift choice on main item

        // GST inputs (used only when GST is enabled; null rate = store default)
        gstRate: product.gstRate ?? null,
        hsnCode: product.hsnCode || "",

        // Product Snapshot
        name: product.name || product.title,
        sku: product.sku,
        image: product.images?.[0] || "",
        urlKey: product.url_key,

        // Variant Snapshot
        variantName: variantData ? variantData.name || variantData.label : null,
        variantSku: variantData ? variantData.sku : null,
        variantImage: variantData
          ? variantData.images?.[0] || product.images?.[0]
          : null,
        variantUrlKey: variantData
          ? variantData.url_key || product.url_key
          : null,
        variantAttributes: variantAttributes,
      });

      // === EXPAND GIFT ITEM ===
      if (
        product.product_type === PRODUCT_TYPES.BUNDLE &&
        selectedGiftSku &&
        product.bundle_config?.gift_slot?.enabled
      ) {
        // Validate gift choice against config
        const isValidGift = product.bundle_config.gift_slot.options.some(
          (opt) => opt.sku === selectedGiftSku
        );

        if (isValidGift) {
          // Fetch gift product (Simple product)
          const giftProduct = await Product.findOne({
            sku: selectedGiftSku,
          }).session(session);

          if (!giftProduct) {
            throw {
              code: "GIFT_PRODUCT_NOT_FOUND",
              message: `Gift product with SKU ${selectedGiftSku} not found`,
            };
          }

          // Check gift stock
          const giftStock =
            giftProduct.stockObj?.available ?? giftProduct.stock ?? 0;
          if (giftStock < itemQuantity) {
            throw {
              code: "OUT_OF_STOCK",
              productId: giftProduct._id,
              productName: giftProduct.title,
              available: giftStock,
              requested: itemQuantity,
              message: `Free gift "${giftProduct.title}" is out of stock`,
            };
          }

          // Build selectedGift snapshot for the bundle item (for order details UI)
          const giftOption = product.bundle_config.gift_slot.options.find(
            (o) => o.sku === selectedGiftSku
          );
          const selectedGift = {
            sku: selectedGiftSku,
            label: giftOption?.label || giftProduct.title,
            image: giftProduct.images?.[0] || giftOption?.image || "",
            title: giftProduct.title || giftProduct.name,
          };

          // Update the bundle order item (last pushed) with selectedGift
          const bundleOrderItem = orderItems[orderItems.length - 1];
          if (bundleOrderItem) {
            bundleOrderItem.selectedGift = selectedGift;
          }

          // Add Gift Line Item (Free)
          orderItems.push({
            productId: giftProduct._id,
            quantity: itemQuantity,
            price: 0,
            regularPrice: giftProduct.pricing?.price || giftProduct.price || 0,
            name: `[Free Gift] ${giftProduct.title}`,
            sku: giftProduct.sku,
            image: giftProduct.images?.[0] || "",
            urlKey: giftProduct.url_key,
            isGift: true, // Marker for UI if needed
            gstRate: giftProduct.gstRate ?? null,
            hsnCode: giftProduct.hsnCode || "",
          });

          // Deduct Gift Stock
          stockUpdates.push({
            type: "REGULAR",
            productId: giftProduct._id,
            quantity: itemQuantity,
          });
        }
      }

      // For bundles, add child stock deductions; for others, add regular stock update
      if (
        product.product_type === PRODUCT_TYPES.BUNDLE &&
        bundleChildDeductions.length > 0
      ) {
        // Bundle: deduct from child SKUs
        for (const childDeduction of bundleChildDeductions) {
          stockUpdates.push({
            type: "BUNDLE_CHILD",
            sku: childDeduction.sku,
            quantity: childDeduction.qty,
            bundleProductId: product._id, // For error reporting
          });
        }
      } else {
        // Regular product or variant
        stockUpdates.push({
          type: "REGULAR",
          productId: product._id,
          variantId: item.variantId || null,
          quantity: itemQuantity,
        });
      }
    }

    // Step 3: Atomic stock decrement
    // stockObj.available is the real count. Legacy records that only have
    // `stock` get it copied over first, so every decrement below matches on
    // `stockObj.available >= qty` alone and a stale `stock` can't oversell.
    await backfillLegacyStock(stockUpdates, session);
    for (const update of stockUpdates) {
      // Handle bundle child SKU deductions
      if (update.type === "BUNDLE_CHILD") {
        // Try SIMPLE product first (root sku)
        let result = await Product.findOneAndUpdate(
          {
            sku: update.sku,
            product_type: PRODUCT_TYPES.SIMPLE,
            "stockObj.available": { $gte: update.quantity },
          },
          {
            $inc: {
              "stockObj.available": -update.quantity,
              stock: -update.quantity,
            },
          },
          { session, new: true }
        );

        // Fallback: variant SKU (CONFIGURABLE product)
        if (!result) {
          result = await Product.findOneAndUpdate(
            {
              variants: {
                $elemMatch: {
                  sku: update.sku,
                  "stockObj.available": { $gte: update.quantity },
                },
              },
            },
            {
              $inc: {
                "variants.$.stockObj.available": -update.quantity,
                "variants.$.stock": -update.quantity,
              },
            },
            { session, new: true }
          );
        }

        if (!result) {
          throw {
            code: "OUT_OF_STOCK",
            bundleProductId: update.bundleProductId,
            childSku: update.sku,
            message: `Bundle child SKU "${update.sku}" out of stock (race condition)`,
          };
        }
      } else if (update.variantId) {
        const result = await Product.findOneAndUpdate(
          {
            _id: update.productId,
            variants: {
              $elemMatch: {
                id: update.variantId,
                "stockObj.available": { $gte: update.quantity },
              },
            },
          },
          {
            $inc: {
              "variants.$.stockObj.available": -update.quantity,
              "variants.$.stock": -update.quantity,
            },
          },
          { session, new: true }
        );

        if (!result) {
          // Fetch product info for better error logging (include variants for variant SKU)
          const productInfo = await Product.findById(update.productId)
            .select("name sku variants")
            .session(session);
          const variantInfo = productInfo?.variants?.find(
            (v) => v.id === update.variantId
          );
          throw {
            code: "OUT_OF_STOCK",
            productId: update.productId,
            productName: productInfo?.name,
            productSku: productInfo?.sku,
            variantId: update.variantId,
            variantSku: variantInfo?.sku,
            message: `Stock exhausted for "${
              productInfo?.name || update.productId
            }" variant ${
              variantInfo?.sku || update.variantId
            } (race condition)`,
          };
        }
      } else {
        // Simple product (or gift); legacy-only stock was backfilled above
        const result = await Product.findOneAndUpdate(
          {
            _id: update.productId,
            "stockObj.available": { $gte: update.quantity },
          },
          {
            $inc: {
              "stockObj.available": -update.quantity,
              stock: -update.quantity,
            },
          },
          { session, new: true }
        );

        if (!result) {
          // Fetch product info for better error logging
          const productInfo = await Product.findById(update.productId)
            .select("name sku")
            .session(session);
          throw {
            code: "OUT_OF_STOCK",
            productId: update.productId,
            productName: productInfo?.name,
            productSku: productInfo?.sku,
            message: `Stock exhausted for "${
              productInfo?.name || update.productId
            }" (race condition)`,
          };
        }
      }
    }

    // Step 4: Calculate pricing
    const SiteSetting = require("../../models/SiteSetting");
    const settings = await SiteSetting.find({ scope: "cart" });
    let freeThreshold = 1000;
    let shippingCost = 60;

    settings.forEach((s) => {
      if (s.key === "cart.shipping.freeThreshold")
        freeThreshold = Number(s.value);
      if (s.key === "cart.shipping.flat") shippingCost = Number(s.value);
    });

    const discountAmount = subtotal - totalAfterDiscount;

    // Step 5: Atomic coupon consumption (supports stacked coupons)
    let couponDiscount = 0;
    let appliedCoupon = null;
    const appliedCoupons = [];

    const cartCoupons = cart.coupons?.length > 0 ? cart.coupons : [];
    logger.info(`🎟️ Cart coupons:`, JSON.stringify(cartCoupons));

    for (const cartCoupon of cartCoupons) {
      const couponMin = cartCoupon.minCartValue ?? 0;
      if (couponMin > 0 && totalAfterDiscount < couponMin) {
        throw {
          code: "COUPON_MIN_NOT_MET",
          couponFailed: true,
          message: `Coupon ${cartCoupon.code} requires a minimum cart value of ₹${couponMin}`,
        };
      }

      logger.info(`🎟️ Consuming coupon ${cartCoupon.code} (value=${totalAfterDiscount}, userId=${userId || "guest"})`);

      const consumption = await consumeCoupon(cartCoupon.code, totalAfterDiscount, userId || null, session);

      logger.info(`🎟️ Consumption result:`, JSON.stringify(consumption));

      if (!consumption.success) {
        throw {
          code: consumption.error,
          message: consumption.message,
          couponFailed: true,
        };
      }

      couponDiscount += consumption.discount;
      appliedCoupons.push({
        code: consumption.coupon.code,
        couponId: consumption.coupon._id,
        discountAmount: consumption.discount,
      });

      logger.info(`✅ Coupon ${cartCoupon.code} consumed. Discount: ₹${consumption.discount}`);
    }

    // Primary coupon for backward compat (first one, or highest discount)
    if (appliedCoupons.length > 0) {
      appliedCoupon = { ...appliedCoupons[0], applied: true };
    }

    // Shipping is decided after all discounts (product + coupon) so the threshold
    // is checked against what the customer actually pays, not the pre-coupon amount.
    const payableBeforeShipping = totalAfterDiscount - couponDiscount;
    const shippingAmount = payableBeforeShipping >= freeThreshold ? 0 : shippingCost;

    // Fetch COD cost if selected
    let codCost = 0;
    if (paymentMethod === PAYMENT_METHODS.COD) {
      const paymentSetting = await SiteSetting.findOne({ key: "payment_methods" }).session(session);
      const codMethod = paymentSetting?.value?.methods?.find(m => m.code === "COD");
      if (codMethod && codMethod.deliveryCodCost) {
        codCost = Number(codMethod.deliveryCodCost) || 0;
      }
    }

    const totalAmount = payableBeforeShipping + shippingAmount + codCost;

    logger.info(
      `💰 Order: Subtotal=${subtotal}, ProductDisc=${discountAmount}, CouponDisc=${couponDiscount}, Shipping=${shippingAmount}, CODFee=${codCost}, Total=${totalAmount}`
    );

    // Step 6: Handle address
    let finalAddressId = addressId;
    let shippingAddressData = null;

    if (isGuest) {
      // Guests always use newAddress (no saved addresses)
      if (!newAddress) {
        throw { code: "ADDRESS_REQUIRED", message: "Shipping address is required for guest checkout" };
      }
      shippingAddressData = toAddressFields(newAddress);
      finalAddressId = null;
    } else if (!addressId && newAddress) {
      // The browser's address form carries empty `_id` / `userId` fields;
      // only the address details are taken, and the owner is the signed-in
      // user (the empty userId used to overwrite it and fail every order).
      const address = new Address({ ...toAddressFields(newAddress), userId });
      const savedAddress = await address.save({ session });
      finalAddressId = savedAddress._id;
      shippingAddressData = savedAddress.toObject();
    } else if (addressId) {
      const existingAddress = await Address.findOne({ _id: addressId, userId }).session(session);
      if (!existingAddress) {
        throw { code: "ADDRESS_NOT_FOUND", message: "Address not found or does not belong to this account" };
      }
      finalAddressId = existingAddress._id;
      shippingAddressData = existingAddress.toObject();
    } else {
      throw { code: "ADDRESS_REQUIRED", message: "Address is required" };
    }

    // Step 7: Create order with pricing snapshot
    // Guests have finalAddressId = null (intentional), so only check shippingAddressData
    if (!shippingAddressData || (!isGuest && !finalAddressId)) {
      return res
        .status(400)
        .json({ message: "Address ID or new address is required" });
    }

    // GST contained in the prices (null when GST is off). Totals are unchanged:
    // prices already include GST, so this only records the breakdown.
    const gstResult = await buildOrderGst({
      items: orderItems,
      couponDiscount,
      shippingCost: shippingAmount,
      codCost,
      customerState: shippingAddressData.state,
    });

    // Step 3: Create Order
    orderId = generateOrderId();

    const order = new Order({
      userId: userId ? new mongoose.Types.ObjectId(userId) : null,
      isGuestOrder: isGuest,
      guestInfo: isGuest ? {
        name: guestInfo.name,
        email: guestInfo.email.toLowerCase().trim(),
        phone: guestPhone,
      } : undefined,
      orderId,
      idempotencyKey, // Store idempotency key with order
      cartId: cart.cartId, // Store cartId for webhook reference
      items: gstResult ? gstResult.items : orderItems,
      gst: gstResult ? gstResult.gst : undefined,
      totalQuantity,
      subtotal,
      shippingCost: shippingAmount,
      codCost: codCost,
      discount: discountAmount + couponDiscount,
      coupon: appliedCoupon,
      coupons: appliedCoupons,
      totalAmount,
      // addressId removed
      shippingAddress: shippingAddressData,
      paymentMethod: paymentMethod,
      orderStatus: "pending",
      statusHistory: [
        { status: "pending", timestamp: new Date() },
      ],
      pricingSnapshot: {
        itemsSubtotal: subtotal,
        productDiscount: discountAmount,
        couponDiscount,
        shipping: shippingAmount,
        codCost: codCost,
        total: totalAmount,
        snapshotAt: new Date(),
      },
      metaTracking: {
        fbp: metaContext?.fbp || req.cookies?._fbp || null,
        fbc: metaContext?.fbc || req.cookies?._fbc || null,
        eventSourceUrl: metaContext?.eventSourceUrl || null,
        clientIp: req.headers["x-forwarded-for"]
          ? (typeof req.headers["x-forwarded-for"] === "string"
              ? req.headers["x-forwarded-for"].split(",")[0].trim()
              : req.headers["x-forwarded-for"][0])
          : req.ip || null,
        clientUserAgent: req.headers["user-agent"] || null,
      },
    });

    await order.save({ session });

    // Step 8: Create payment record
    const payment = new Payment({
      orderId: order._id,
      userId,
      amount: totalAmount,
      method: paymentMethod || PAYMENT_METHODS.COD,
      status: paymentMethod === PAYMENT_METHODS.COD ? "pending" : "initiated",
    });

    await payment.save({ session });

    // Step 9: Update cart status
    const cartUpdate = {
      orderId: order._id,
    };

    if (paymentMethod === PAYMENT_METHODS.COD) {
      cartUpdate.status = "ordered";
      cartUpdate.completedAt = new Date();
    } else {
      cartUpdate.status = "checkout";
    }

    await Cart.findByIdAndUpdate(cart._id, cartUpdate, { session });

    // === COMMIT TRANSACTION ===
    await session.commitTransaction();

    // New order affects order counts / dashboards / reports immediately
    invalidateOrderReportCaches("order created");

    // After a successful order, any other live carts for the same account are
    // stale duplicates (e.g. an unfinished checkout in another tab/browser).
    // Demote them to "abandoned" so /cart/get can't resurrect purchased items
    // via the logged-in restore path. Best-effort; never blocks the response.
    if (cart.userId) {
      try {
        await Cart.updateMany(
          {
            userId: cart.userId,
            _id: { $ne: cart._id },
            status: { $in: ["active", "checkout"] },
          },
          { $set: { status: "abandoned" } }
        );
      } catch (cleanupErr) {
        logger.error(
          `❌ Failed to demote sibling carts for order ${order.orderId}:`,
          cleanupErr
        );
      }
    }

    logger.info(
      `✅ Order ${order.orderId} created successfully in transaction`
    );

    // Step 10: Return response based on payment method
    if (paymentMethod === PAYMENT_METHODS.RAZORPAY) {
      try {
        const response = await razorpaySDK.initiatePayment({
          orderId,
          amount: Math.round(totalAmount * 100),
        });
        if (response?.razorpayOrderId) {
          return res.status(200).json({
            success: true,
            message: "Razorpay order created successfully",
            paymentMode: "razorpay",
            orderId,
            ...response,
          });
        } else {
          throw new Error("Razorpay Order ID missing from response");
        }
      } catch (error) {
        logger.error("❌ Error initiating Razorpay payment:", { message: error.message, stack: error.stack });

        // === CLEANUP LONE ORDER (Case 3: Payment Init Failed) ===
        // Since transaction is already committed, we must manually undo changes.
        try {
          logger.info(`⚠️ Cleaning up failed order ${order.orderId}...`);

          // 1. Cancel the order
          // A real "cancelled" history entry, so the order timeline can show
          // when and why it was cancelled (same shape as paymentReconciler)
          await Order.findByIdAndUpdate(order._id, {
            $set: { orderStatus: "cancelled", paymentStatus: "failed" },
            $push: {
              statusHistory: {
                status: "cancelled",
                note: "Payment initiation failed - Auto-cancelled",
              },
            },
          });

          // 2. Release Stock (single bulkWrite instead of one update per item)
          await releaseStockUpdates(stockUpdates);
          await releaseOrderCoupons(order);

          // 3. Reset cart to active so the user can restart checkout from the cart page.
          await Cart.findByIdAndUpdate(cart._id, {
            $set: { status: "active", completedAt: null },
            $unset: { orderId: "" },
          });

          logger.info(`✅ Cleanup successful for order ${order.orderId}`);
        } catch (cleanupError) {
          logger.error(
            "🔥 CRITICAL: Failed to cleanup order after Razorpay payment error:",
            cleanupError
          );
        }

        return res.status(500).json({
          success: false,
          message: "Failed to initiate payment. Order cancelled.",
          orderCancelled: true,
        });
      }
    }

    if (paymentMethod === PAYMENT_METHODS.PHONEPE) {
      try {
        const response = await phonepeSDK.initiatePayment({
          orderId,
          amount: Math.round(totalAmount * 100),
        });
        if (response?.redirectUrl) {
          return res.status(200).json({
            success: true,
            message: "Redirecting to PhonePe payment gateway",
            paymentMode: "phonepe",
            ...response,
          });
        } else {
          throw new Error("Redirect URL missing from SDK response");
        }
      } catch (error) {
        void logError(error, {
          source: "orders/orderController.createOrder",
          req,
          statusCode: 502,
          metadata: {
            stage: "phonepe_payment_initiation",
            orderId,
            cartId: cart.cartId,
            paymentMethod,
            gateway: "phonepe",
            userId,
          },
        });

        // === CLEANUP LONE ORDER (Case 3: Payment Init Failed) ===
        // Since transaction is already committed, we must manually undo changes.
        try {
          logger.info(`⚠️ Cleaning up failed order ${order.orderId}...`);

          // 1. Cancel the order
          // A real "cancelled" history entry, so the order timeline can show
          // when and why it was cancelled (same shape as paymentReconciler)
          await Order.findByIdAndUpdate(order._id, {
            $set: { orderStatus: "cancelled", paymentStatus: "failed" },
            $push: {
              statusHistory: {
                status: "cancelled",
                note: "Payment initiation failed - Auto-cancelled",
              },
            },
          });

          // 2. Release Stock (single bulkWrite instead of one update per item)
          await releaseStockUpdates(stockUpdates);
          await releaseOrderCoupons(order);

          // 3. Reset cart to active so the user can restart checkout from the cart page.
          await Cart.findByIdAndUpdate(cart._id, {
            $set: { status: "active", completedAt: null },
            $unset: { orderId: "" },
          });

          logger.info(`✅ Cleanup successful for order ${order.orderId}`);
        } catch (cleanupError) {
          void logError(cleanupError, {
            source: "orders/orderController.createOrder",
            req,
            statusCode: 500,
            metadata: {
              stage: "phonepe_payment_cleanup",
              orderId,
              cartId: cart._id?.toString?.() || cart.cartId,
              paymentMethod,
              gateway: "phonepe",
              userId,
            },
          });
          // Alert admin/sentry here
        }

        return res.status(500).json({
          success: false,
          message: "Failed to initiate payment. Order cancelled.",
                    orderCancelled: true,
        });
      }
    }

    // COD or other methods
    const { emitEvent } = require("../../services/socketService");
    const { createOrderNotification } = require("../admin/notificationController");

    const notificationPayload = {
      orderId: order.orderId,
      orderDbId: order._id,
      totalAmount: order.totalAmount,
      customerName:
        shippingAddressData?.fullName ||
        shippingAddressData?.name ||
        guestInfo?.name ||
        "Customer",
      itemsCount: totalQuantity,
      createdAt: order.createdAt,
    };

    emitEvent("newOrder", notificationPayload);

    // Persist notification to DB (fire-and-forget — don't block order response)
    createOrderNotification(notificationPayload).catch((err) =>
      logger.error("❌ Failed to persist notification:", err)
    );

    // Send order confirmation invoice to all customers (guest and registered)
    const { sendOrderConfirmationEmail } = require("../../services/emailService");
    sendOrderConfirmationEmail(order, { onlyOnce: true }).catch((err) =>
      logger.error("❌ Failed to send order confirmation email:", { message: err.message, stack: err.stack })
    );

    // Meta Conversions API (CAPI) Purchase event
    const { trackPurchase } = require("../../services/metaConversionService");
    trackPurchase({ order, req, metaContext }).catch((err) =>
      logger.error("❌ [META CAPI] Failed to track purchase for COD order:", err)
    );

    return res.status(201).json({
      success: true,
      message: "Order placed successfully",
      paymentMode: "cod",
      orderId: order.orderId,
      totalAmount: order.totalAmount || order.pricing?.payableAmount || order.pricing?.grandTotal || order.payableAmount || 0,
      isGuestOrder: isGuest,
      requiresPayment: false,
    });
  } catch (error) {
    await session.abortTransaction();

    // Two orders touching the same product at the same moment (or a double
    // tap on "Place order") can hit a write conflict while stock is reduced.
    // MongoDB labels these TransientTransactionError: the transaction was
    // rolled back, nothing was saved, and running it again is the documented
    // fix. Everything before the transaction only reads (or re-checks an
    // earlier Razorpay attempt), so the whole request is retried once.
    if (isRetryableTransactionError(error) && !req.orderTransactionRetried) {
      req.orderTransactionRetried = true;
      logger.warn("[orders] transaction write conflict; retrying the order once", {
        cartId: req.body?.cartId || null,
      });
      return createOrder(req, res);
    }

    void logError(error, {
      source: "orders/orderController.createOrder",
      req,
      // Our own business errors carry a string code (OUT_OF_STOCK, ...) and
      // are the shopper's 400s. Database errors carry a NUMBER (112 write
      // conflict, ...) and are real server failures — they were logged as 400.
      statusCode: error.statusCode || (typeof error.code === "string" ? 400 : 500),
      metadata: {
        stage: "order_creation",
        orderId,
        cartId: req.body?.cartId || req.cookies?.cart_id || null,
        paymentMethod: req.body?.paymentMethod || null,
        userId,
        errorCode: error.code || error.errorCode || null,
      },
    });

    // Structured error responses
    if (error.code === "OUT_OF_STOCK") {
      return res.status(400).json({
        success: false,
        errorCode: "OUT_OF_STOCK",
        message: error.message || "Insufficient stock",
        productId: error.productId,
        productName: error.productName,
        productSku: error.productSku,
        variantId: error.variantId,
        variantSku: error.variantSku,
      });
    }

    if (error.code === "INVALID_QUANTITY") {
      return res.status(400).json({
        success: false,
        errorCode: "INVALID_QUANTITY",
        message: error.message,
      });
    }

    if (error.code === "COUPON_EXHAUSTED" || error.couponFailed) {
      return res.status(400).json({
        success: false,
        errorCode: error.code || "COUPON_FAILED",
        couponFailed: true,
        message: error.message || "Coupon has been fully redeemed",
      });
    }

    if (error.code === "CHECKOUT_NOT_STARTED") {
      return res.status(400).json({
        success: false,
        errorCode: "CHECKOUT_NOT_STARTED",
        message: error.message,
      });
    }

    if (error.code === "CHECKOUT_EXPIRED") {
      return res.status(400).json({
        success: false,
        errorCode: "CHECKOUT_EXPIRED",
        message: error.message,
      });
    }

    if (error.code === "PRODUCT_NOT_AVAILABLE") {
      return res.status(400).json({
        success: false,
        errorCode: "PRODUCT_NOT_AVAILABLE",
        message: error.message || "This product is no longer available",
        productId: error.productId,
      });
    }

    if (
      error.code === "ADDRESS_NOT_FOUND" ||
      error.code === "ADDRESS_REQUIRED"
    ) {
      return res.status(400).json({
        success: false,
        errorCode: error.code,
        message: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      message: "Order creation failed",
          });
  } finally {
    session.endSession();
  }
};

module.exports = createOrder;
module.exports.isRetryableTransactionError = isRetryableTransactionError;
