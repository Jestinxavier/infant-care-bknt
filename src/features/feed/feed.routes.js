const express = require("express");
const { getMetaCatalogFeed } = require("./metaCatalogFeed");

const router = express.Router();

/**
 * @swagger
 * /api/v1/feeds/meta-catalog.csv:
 *   get:
 *     summary: Meta catalogue data feed (CSV) of every published product/variant
 *     description: Paste this URL into Commerce Manager as a scheduled data feed. Item ids are SKUs, matching the pixel / Conversions API content_ids.
 *     tags: [Feeds]
 *     responses:
 *       200:
 *         description: CSV feed
 */
router.get("/meta-catalog.csv", getMetaCatalogFeed);

module.exports = router;
