const express = require("express");
const path = require("path");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const mongoSanitize = require("express-mongo-sanitize");
const dotenv = require("dotenv");
const ApiError = require("./core/ApiError");

// Load backend env files explicitly so startup does not depend on the
// current working directory.
dotenv.config({ path: path.resolve(__dirname, "../.env") });
if (process.env.NODE_ENV !== "production") {
  dotenv.config({
    path: path.resolve(__dirname, "./config/development.env"),
    override: false,
  });
}

// Sentry must be initialized before any other require that might throw
const Sentry = require("@sentry/node");
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || "production",
    tracesSampleRate: process.env.NODE_ENV === "production" ? 0.1 : 0,
  });
}

const app = express();

// Trust the first proxy (Render, Vercel, Nginx) so rate-limit sees real client IPs
app.set("trust proxy", 1);

app.use(helmet());

// Strip MongoDB operator keys ($gt, $where, etc.) from req.body and req.params
// req.query is a read-only getter in Express 5 so mongoSanitize() cannot be used directly
app.use((req, res, next) => {
  if (req.body) req.body = mongoSanitize.sanitize(req.body);
  if (req.params) req.params = mongoSanitize.sanitize(req.params);
  next();
});

// CORS setup
const allowedOrigins = [
  process.env.FRONTEND_URL,
  process.env.DASHBOARD_URL,
  process.env.FRONTEND_URL_WWW,
]
  .filter(Boolean)
  .map((url) => url.trim().replace(/\/$/, ""));

const isDevelopment = process.env.NODE_ENV !== "production";

const corsOptions = {
  origin(origin, callback) {
    if (!origin) {
      return callback(null, true);
    }

    // Dev: Vite dev server (pnpm dev --host) is reachable from any LAN IP/port,
    // so reflect any origin instead of maintaining a per-machine allowlist.
    if (isDevelopment) {
      return callback(null, true);
    }

    const normalizedOrigin = origin.trim().replace(/\/$/, "");

    if (allowedOrigins.includes(normalizedOrigin)) {
      return callback(null, true);
    }

    require("./utils/logger").warn(`CORS blocked: ${origin}`);
    // 403, not a plain Error: a request from another site (usually a scanner
    // probing paths like /v1/graphql) is the caller's problem, not a server
    // fault. A plain Error became a 500 and filled the error log.
    callback(ApiError.forbidden("Not allowed by CORS"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "Accept",
    "Origin",
    "x-cart-id",
    "x-guest-cart-id",
    "X-Client-Type",
    "X-Platform",
    "Access-Control-Allow-Origin",
    "idempotency-key",
  ],
  exposedHeaders: ["set-cookie", "Content-Disposition", "X-Row-Count"],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));

// Cookie Parser Middleware
app.use(cookieParser());

// Webhook route (MUST be defined before global express.json() to capture rawBody)
// Both /api/webhook/phonepe (singular) and /api/webhooks/phonepe (plural) are handled
// because PhonePe dashboard may be configured with either spelling
const { phonepeWebhook } = require("./controllers/payment/phonepeSDK");
const { razorpayWebhook } = require("./controllers/payment/razorpaySDK");
const { wlog } = require("./utils/webhookLogger");
const webhookMiddleware = [
  (req, res, next) => {
    wlog("REQUEST_RECEIVED", {
      url: req.originalUrl,
      ip: req.ip,
      hasAuth: !!req.headers["authorization"],
      authPreview: req.headers["authorization"]?.substring(0, 30) + "...",
      contentType: req.headers["content-type"],
      contentLength: req.headers["content-length"],
    });
    next();
  },
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf.toString();
      wlog("BODY_CAPTURED", { bodyLength: buf.length });
    },
  }),
  phonepeWebhook,
];
const razorpayWebhookMiddleware = [
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf.toString();
    },
  }),
  razorpayWebhook,
];
app.post("/api/webhooks/phonepe", ...webhookMiddleware);
app.post("/api/webhook/phonepe", ...webhookMiddleware);
app.post("/api/webhooks/razorpay", ...razorpayWebhookMiddleware);

// Middleware
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ limit: "1mb", extended: true }));

// Maintenance mode guard (runs before all storefront routes; admin/webhook/settings exempt)
const maintenanceGuard = require("./middlewares/maintenanceMiddleware");
app.use(maintenanceGuard);

// Routes
const authRoutes = require("./routes/auth");
const productRoutes = require("./routes/product");
const categoryRoutes = require("./routes/categoryRoutes");
const variantRoutes = require("./routes/variantRoutes");
const filterRoutes = require("./routes/filterRoutes");
const hybridCartRoutes = require("./routes/hybridCartRoutes");
const emailPreferenceRoutes = require("./routes/emailPreferenceRoutes");
const adminAbandonedCartRoutes = require("./routes/adminAbandonedCartRoutes");
const posAdminRoutes = require("./features/pos/pos.admin.routes");
const orderRoutes = require("./routes/orderRoutes");
const addressRoutes = require("./routes/addressRoutes");
const reviewRoutes = require("./routes/reviewRoutes");
const wishlistRoutes = require("./routes/wishlistRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const healthRoutes = require("./routes/healthRoutes");
const homepageRoutes = require("./routes/homepageRoutes");
const footerRoutes = require("./routes/footerRoutes");
// Old CMS routes (keeping for backward compatibility if needed)
// const cmsRoutes = require("./routes/cmsRoutes");
const faqRoutes = require("./routes/faqRoutes");
const faqCategoryRoutes = require("./routes/faqCategoryRoutes");
const siteSettingsRoutes = require("./routes/siteSettingsRoutes");
const chatRoutes = require("./routes/chatRoutes");

// New feature-based CMS routes
const cmsAdminRoutes = require("./features/cms/cms.admin.routes");
const cmsPublicRoutes = require("./features/cms/cms.routes");
const cmsProductRoutes = require("./features/product/product.cms.routes");
// Static Pages CMS (unified draft/publish pages) — admin + public
const pagesAdminRoutes = require("./features/cms/pages/pages.admin.routes");
const pagesPublicRoutes = require("./features/cms/pages/pages.public.routes");

// Admin routes - using environment variable for prefix
const adminRoutes = require("./routes/adminRoutes");
const deliveryPartnerRoutes = require("./routes/deliveryPartnerRoutes");
const assetRoutes = require("./routes/asset");
const attributeRoutes = require("./routes/attributeRoutes");
const collectionRoutes = require("./routes/collectionRoutes");
const collectionStorefrontRoutes = require("./routes/collectionStorefrontRoutes");
const analyticsRoutes = require("./routes/analyticsRoutes");
const ADMIN_PREFIX = process.env.ADMIN_API_PREFIX || "/admin";

// Storefront routes (unchanged)
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/product", productRoutes);
app.use("/api/v1/category", categoryRoutes);
app.use("/api/v1/collection", collectionStorefrontRoutes);
app.use("/api/v1/variants", variantRoutes);
app.use("/api/v1/filter", filterRoutes);
app.use("/api/v1/cart", hybridCartRoutes);
app.use("/api/v1/email", emailPreferenceRoutes);
app.use("/api/v1/orders", orderRoutes);
app.use("/api/v1/addresses", addressRoutes);
app.use("/api/v1/review", reviewRoutes);
app.use("/api/v1/wishlist", wishlistRoutes);
app.use("/api/v1/payments", paymentRoutes);
app.use("/api/v1/health", healthRoutes);
app.use("/api/v1/homepage", homepageRoutes);
app.use("/api/v1/footer", footerRoutes);
app.use("/api/v1/faqs", faqRoutes);
app.use("/api/v1/stock-notify", require("./routes/stockNotificationRoutes"));
app.use("/api/v1/meta", require("./routes/metaConversionRoutes"));
app.use("/api/v1/feeds", require("./features/feed/feed.routes")); // Meta catalogue feed
app.use("/api/v1/settings", siteSettingsRoutes); // Public settings endpoint
app.use("/api/v1/chat", chatRoutes);
// CMS product routes (lightweight for widgets) - Must be before general /cms route
app.use("/api/v1/cms/products", cmsProductRoutes);
// Static Pages CMS public routes (must be mounted before generic /cms/:page)
app.use("/api/v1/cms", pagesPublicRoutes);
app.use("/api/v1/cms", cmsPublicRoutes);

// NOTE: /api/v1/payments (plural) is the canonical route — duplicate /payment removed.

// Admin routes - mounted with configurable prefix
app.use(`/api/v1${ADMIN_PREFIX}`, adminRoutes);
app.use(`/api/v1${ADMIN_PREFIX}/delivery-partners`, deliveryPartnerRoutes);
// CMS routes under admin (using new feature-based routes)
app.use(`/api/v1${ADMIN_PREFIX}/cms`, cmsAdminRoutes);
// Static Pages CMS under admin (unified draft/publish pages)
app.use(`/api/v1${ADMIN_PREFIX}/pages`, pagesAdminRoutes);
// Media routes under admin
const mediaRoutes = require("./routes/mediaRoutes");
app.use(`/api/v1${ADMIN_PREFIX}/media`, mediaRoutes);

// FAQ Category Management (Admin only)
app.use(`/api/v1${ADMIN_PREFIX}/faq-categories`, faqCategoryRoutes);

// Site Settings Management (Admin only)
app.use(`/api/v1${ADMIN_PREFIX}/settings`, siteSettingsRoutes);
app.use(`/api/v1${ADMIN_PREFIX}/abandoned-carts`, adminAbandonedCartRoutes);
app.use(`/api/v1${ADMIN_PREFIX}/pos`, posAdminRoutes);

// CSV temp image routes under admin
const csvImageRoutes = require("./routes/csvImageRoutes");
app.use(`/api/v1${ADMIN_PREFIX}/csv-images`, csvImageRoutes);

// Asset management routes under admin
app.use(`/api/v1${ADMIN_PREFIX}/assets`, assetRoutes);

// Attribute management routes (public GET, admin CUD)
app.use("/api/v1/attributes", attributeRoutes);
app.use(`/api/v1${ADMIN_PREFIX}/attributes`, attributeRoutes);
app.use(`/api/v1${ADMIN_PREFIX}/collections`, collectionRoutes);

// Behavioral analytics tracking (public, anonymous, fire-and-forget)
app.use("/api/v1/analytics", analyticsRoutes);

// Swagger API Documentation — dev only.
// Required here, not at the top: building the spec runs swagger-jsdoc, whose
// ref parser calls the deprecated url.parse() (DEP0169 warning on Node 24),
// and production never serves the docs anyway.
if (process.env.NODE_ENV !== "production") {
  const swaggerUi = require("swagger-ui-express");
  const swaggerSpec = require("./config/swagger");
  app.use(
    "/api-docs",
    swaggerUi.serve,
    swaggerUi.setup(swaggerSpec, {
      customCss: ".swagger-ui .topbar { display: none }",
      customSiteTitle: "Online Shopping API Docs",
    }),
  );
}

// Keep your version logic if needed, but make timestamp dynamic
app.get("/", (req, res) => {
  const now = new Date().toISOString();
  const versionString = `1.0.1`;
  res.send(
    `API is running 🚀\n\nServer time: ${now}\n\nAPI version: ${versionString}`,
  );
});

// Public email logo (URL used in emails to avoid large base64 → "Message clipped")
app.get("/email-logo.png", (req, res) => {
  const logoPath = path.join(__dirname, "mail_templates", "logo.png");
  res.sendFile(logoPath, { maxAge: "1d" });
});

const {
  checkOrderStatus,
  manualCheckPaymentStatus,
} = require("./controllers/payment/phonepeSDK");
const {
  checkOrderStatus: checkRazorpayOrderStatus,
} = require("./controllers/payment/razorpaySDK");

app.get("/order-confirmation", checkOrderStatus);
app.get("/razorpay-confirmation", checkRazorpayOrderStatus);
// Manual payment status check — admin only
const verifyToken = require("./middlewares/authMiddleware");
const requireAdmin = require("./middlewares/adminMiddleware");
app.get("/api/payments/check/:orderId", verifyToken, requireAdmin, manualCheckPaymentStatus);

const errorMiddleware = require("./core/middleware/errorMiddleware");

// 404 handler
app.use((req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

// Sentry error handler must come before the custom error handler
if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app);
}

// Global error handler
app.use(errorMiddleware);

module.exports = app;
