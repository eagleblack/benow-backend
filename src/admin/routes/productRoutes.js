// src/admin/routes/productRoutes.js
const express = require("express");
const router = express.Router();
const pool = require("../../config/db");
const {
  upsertPlayStoreProduct,
  activatePlayStoreProduct,
  deactivatePlayStoreProduct,
  removePlayStoreProduct,
} = require("../../services/googlePlayService");

/**
 * Format a database row to both camelCase and snake_case for frontend/backend compatibility
 */
function formatProduct(p) {
  if (!p) return null;
  const originalPrice = Number(p.original_price || 0);
  const discountPercent = Number(p.discount_percent || 0);
  const sellingPrice = Number(p.selling_price || 0);
  const coins = Number(p.coins || 0);

  return {
    id: p.id,
    sku: p.product_id,
    productId: p.product_id,
    product_id: p.product_id,
    title: p.title || "",
    description: p.description || "",
    coins,
    originalPrice,
    original_price: originalPrice,
    discountPercent,
    discount_percent: discountPercent,
    sellingPrice,
    selling_price: sellingPrice,
    calculatedSellingPrice: sellingPrice,
    currency: p.currency || "INR",
    tag: p.tag || null,
    iconUrl: p.icon_url || null,
    icon_url: p.icon_url || null,
    isActive: Boolean(p.is_active),
    is_active: Boolean(p.is_active),
    googlePlaySyncStatus: p.play_store_status || "pending",
    play_store_status: p.play_store_status || "pending",
    syncError: p.play_store_error || null,
    play_store_error: p.play_store_error || null,
    createdAt: p.created_at,
    created_at: p.created_at,
    updatedAt: p.updated_at,
    updated_at: p.updated_at,
  };
}

/**
 * Sanitize product_id (SKU)
 */
function sanitizeSku(sku) {
  return String(sku || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_.-]/g, "_")
    .slice(0, 100);
}

/**
 * Helper to build SQL WHERE clause targeting either numeric serial ID or string product_id (SKU)
 */
function getProductLookupQuery(param, paramIndex = 1) {
  const trimmed = String(param || "").trim();
  const isNumeric = /^\d+$/.test(trimmed);
  if (isNumeric) {
    return {
      sql: `(id = $${paramIndex}::int OR product_id = $${paramIndex}::text)`,
      value: trimmed,
    };
  }
  return {
    sql: `product_id = $${paramIndex}`,
    value: trimmed,
  };
}

/**
 * GET /api/admin/products
 * Fetch all coin packs (active and inactive) with top-level stats
 */
router.get("/", async (req, res) => {
  try {
    const countsSql = `
      SELECT 
        COUNT(*)::INT AS total,
        COUNT(*) FILTER (WHERE is_active IS TRUE)::INT AS active_count,
        COUNT(*) FILTER (WHERE play_store_status = 'synced')::INT AS synced_count,
        COUNT(*) FILTER (WHERE play_store_status = 'failed')::INT AS failed_count,
        COALESCE(MAX(coins), 0)::INT AS max_coins
      FROM products;
    `;

    const productsSql = `
      SELECT *
      FROM products
      ORDER BY coins ASC, id ASC;
    `;

    const [countsResult, productsResult] = await Promise.all([
      pool.query(countsSql),
      pool.query(productsSql),
    ]);

    const countsRow = countsResult.rows[0] || {};
    const formattedProducts = productsResult.rows.map(formatProduct);

    return res.status(200).json({
      success: true,
      counts: {
        total: countsRow.total || 0,
        activeCount: countsRow.active_count || 0,
        syncedCount: countsRow.synced_count || 0,
        failedCount: countsRow.failed_count || 0,
        maxCoins: countsRow.max_coins || 0,
      },
      products: formattedProducts,
    });
  } catch (error) {
    console.error("[AdminProducts] GET / error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch coin packs: " + (error.message || "Database error"),
    });
  }
});

/**
 * GET /api/admin/products/:id
 * Fetch details of a single coin pack by ID or SKU
 */
router.get("/:id", async (req, res) => {
  try {
    const lookup = getProductLookupQuery(req.params.id, 1);
    const result = await pool.query(
      `SELECT * FROM products WHERE ${lookup.sql} LIMIT 1`,
      [lookup.value]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: `Coin pack '${req.params.id}' not found`,
      });
    }

    return res.status(200).json({
      success: true,
      product: formatProduct(result.rows[0]),
    });
  } catch (error) {
    console.error(`[AdminProducts] GET /:id (${req.params.id}) error:`, error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch coin pack details",
    });
  }
});

/**
 * POST /api/admin/products
 * Create a new coin pack SKU
 */
router.post("/", async (req, res) => {
  try {
    const rawSku = req.body.sku || req.body.product_id || req.body.productId;
    const title = (req.body.title || "").trim();
    const description = (req.body.description || "").trim();
    const coins = parseInt(req.body.coins, 10);
    const originalPrice = Number(req.body.originalPrice ?? req.body.original_price);
    const discountPercent = Number(req.body.discountPercent ?? req.body.discount_percent ?? 0);
    const tag = req.body.tag ? String(req.body.tag).trim() : null;
    const iconUrl = req.body.iconUrl || req.body.icon_url || req.body.icon || null;
    const currency = (req.body.currency || "INR").trim().toUpperCase();
    const isActive = req.body.isActive !== undefined ? Boolean(req.body.isActive) : (req.body.is_active !== undefined ? Boolean(req.body.is_active) : true);

    const sku = sanitizeSku(rawSku);

    // Validations
    if (!sku) {
      return res.status(400).json({ success: false, message: "Valid SKU / product_id is required" });
    }
    if (!title) {
      return res.status(400).json({ success: false, message: "Coin pack title is required" });
    }
    if (isNaN(coins) || coins <= 0) {
      return res.status(400).json({ success: false, message: "Coins must be a positive integer" });
    }
    if (isNaN(originalPrice) || originalPrice <= 0) {
      return res.status(400).json({ success: false, message: "Original price must be greater than 0" });
    }
    if (isNaN(discountPercent) || discountPercent < 0 || discountPercent > 100) {
      return res.status(400).json({ success: false, message: "Discount percent must be between 0 and 100" });
    }

    // Calculate effective selling price
    let sellingPrice = Number(req.body.calculatedSellingPrice ?? req.body.sellingPrice ?? req.body.selling_price);
    if (isNaN(sellingPrice) || sellingPrice <= 0) {
      sellingPrice = Math.max(1, Math.round(originalPrice * (1 - discountPercent / 100)));
    }

    // Check if SKU already exists
    const existingCheck = await pool.query(
      `SELECT id FROM products WHERE product_id = $1 LIMIT 1`,
      [sku]
    );
    if (existingCheck.rowCount > 0) {
      return res.status(409).json({
        success: false,
        message: `Product SKU '${sku}' already exists in the catalog`,
      });
    }

    // Insert into Postgres
    const insertRes = await pool.query(
      `
      INSERT INTO products (
        product_id, title, description, coins, original_price, discount_percent, selling_price, currency, tag, icon_url, is_active, play_store_status, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', NOW())
      RETURNING *;
      `,
      [sku, title, description, coins, originalPrice, discountPercent, sellingPrice, currency, tag, iconUrl, isActive]
    );

    let savedProduct = insertRes.rows[0];

    // Optional background Google Play Sync attempt (syncs title, description, sellingPrice, currency, and tags)
    let playStoreSynced = false;
    let syncErrorMsg = null;
    try {
      await upsertPlayStoreProduct({
        productId: sku,
        title,
        description,
        sellingPrice,
        currency,
        tag,
      });
      await activatePlayStoreProduct(sku);
      playStoreSynced = true;

      const updateSyncRes = await pool.query(
        `UPDATE products SET play_store_status = 'synced', play_store_error = NULL, updated_at = NOW() WHERE id = $1 RETURNING *;`,
        [savedProduct.id]
      );
      savedProduct = updateSyncRes.rows[0];
    } catch (playErr) {
      console.warn(`[AdminProducts] Google Play initial sync skipped or failed for SKU ${sku}:`, playErr.message);
      syncErrorMsg = playErr?.response?.data?.error?.message || playErr.message || "Google Play sync pending";
      const updateFailedRes = await pool.query(
        `UPDATE products SET play_store_status = 'failed', play_store_error = $1, updated_at = NOW() WHERE id = $2 RETURNING *;`,
        [syncErrorMsg, savedProduct.id]
      );
      savedProduct = updateFailedRes.rows[0];
    }

    return res.status(201).json({
      success: true,
      message: playStoreSynced
        ? `Coin pack '${title}' created and synced with Google Play Console!`
        : `Coin pack '${title}' created successfully (Google Play sync marked as ${savedProduct.play_store_status}).`,
      product: formatProduct(savedProduct),
    });
  } catch (error) {
    console.error("[AdminProducts] POST / error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create coin pack: " + (error.message || "Server error"),
    });
  }
});

/**
 * PUT /api/admin/products/:id
 * Update an existing coin pack (including SKU, pricing, tags, icons)
 * and automatically re-sync changes with Google Play Console.
 */
router.put("/:id", async (req, res) => {
  try {
    const lookup = getProductLookupQuery(req.params.id, 1);
    const existingCheck = await pool.query(
      `SELECT * FROM products WHERE ${lookup.sql} LIMIT 1`,
      [lookup.value]
    );

    if (existingCheck.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: `Coin pack '${req.params.id}' not found`,
      });
    }

    const current = existingCheck.rows[0];

    // 1. Enforce SKU Immutability: Product SKU cannot be changed once created
    const rawSku = req.body.sku || req.body.product_id || req.body.productId;
    if (rawSku) {
      const sanitized = sanitizeSku(rawSku);
      if (sanitized && sanitized !== current.product_id) {
        return res.status(400).json({
          success: false,
          message: `Product SKU cannot be changed once created. (Current SKU: '${current.product_id}')`,
        });
      }
    }

    const title = req.body.title !== undefined ? String(req.body.title).trim() : current.title;
    const description = req.body.description !== undefined ? String(req.body.description).trim() : current.description;
    const coins = req.body.coins !== undefined ? parseInt(req.body.coins, 10) : Number(current.coins);
    const originalPrice = req.body.originalPrice !== undefined || req.body.original_price !== undefined
      ? Number(req.body.originalPrice ?? req.body.original_price)
      : Number(current.original_price);
    const discountPercent = req.body.discountPercent !== undefined || req.body.discount_percent !== undefined
      ? Number(req.body.discountPercent ?? req.body.discount_percent)
      : Number(current.discount_percent);
    const tag = req.body.tag !== undefined ? (req.body.tag ? String(req.body.tag).trim() : null) : current.tag;
    const iconUrl = req.body.iconUrl !== undefined || req.body.icon_url !== undefined || req.body.icon !== undefined
      ? (req.body.iconUrl ?? req.body.icon_url ?? req.body.icon)
      : current.icon_url;
    const currency = req.body.currency ? String(req.body.currency).trim().toUpperCase() : current.currency;
    const isActive = req.body.isActive !== undefined ? Boolean(req.body.isActive) : (req.body.is_active !== undefined ? Boolean(req.body.is_active) : current.is_active);

    if (!title) {
      return res.status(400).json({ success: false, message: "Title cannot be empty" });
    }
    if (isNaN(coins) || coins <= 0) {
      return res.status(400).json({ success: false, message: "Coins must be greater than 0" });
    }
    if (isNaN(originalPrice) || originalPrice <= 0) {
      return res.status(400).json({ success: false, message: "Original price must be greater than 0" });
    }

    let sellingPrice = Number(req.body.calculatedSellingPrice ?? req.body.sellingPrice ?? req.body.selling_price);
    if (isNaN(sellingPrice) || sellingPrice <= 0) {
      sellingPrice = Math.max(1, Math.round(originalPrice * (1 - discountPercent / 100)));
    }

    // 2. Update Database Record (keeping product_id immutable)
    const updateRes = await pool.query(
      `
      UPDATE products
      SET
        title = $1,
        description = $2,
        coins = $3,
        original_price = $4,
        discount_percent = $5,
        selling_price = $6,
        currency = $7,
        tag = $8,
        icon_url = $9,
        is_active = $10,
        play_store_status = 'pending',
        updated_at = NOW()
      WHERE id = $11
      RETURNING *;
      `,
      [title, description, coins, originalPrice, discountPercent, sellingPrice, currency, tag, iconUrl, isActive, current.id]
    );

    let savedProduct = updateRes.rows[0];

    // 3. Automatically Re-Sync Updated Product to Google Play Console
    let playStoreSynced = false;
    let syncErrorMsg = null;
    try {
      await upsertPlayStoreProduct({
        productId: savedProduct.product_id,
        title,
        description,
        sellingPrice,
        currency,
        tag,
      });

      if (isActive) {
        await activatePlayStoreProduct(savedProduct.product_id);
      } else {
        await deactivatePlayStoreProduct(savedProduct.product_id);
      }

      playStoreSynced = true;

      const syncSuccessRes = await pool.query(
        `UPDATE products SET play_store_status = 'synced', play_store_error = NULL, updated_at = NOW() WHERE id = $1 RETURNING *;`,
        [current.id]
      );
      savedProduct = syncSuccessRes.rows[0];
    } catch (syncErr) {
      console.warn(`[AdminProducts] Google Play re-sync failed for SKU '${savedProduct.product_id}':`, syncErr?.response?.data || syncErr.message);
      syncErrorMsg = syncErr?.response?.data?.error?.message || syncErr.message || "Google Play sync failed";

      const syncFailedRes = await pool.query(
        `UPDATE products SET play_store_status = 'failed', play_store_error = $1, updated_at = NOW() WHERE id = $2 RETURNING *;`,
        [syncErrorMsg, current.id]
      );
      savedProduct = syncFailedRes.rows[0];
    }

    return res.status(200).json({
      success: true,
      message: playStoreSynced
        ? `Coin pack '${title}' updated and synced with Google Play Console!`
        : `Coin pack '${title}' updated in DB, but Google Play sync failed (${syncErrorMsg}).`,
      product: formatProduct(savedProduct),
    });
  } catch (error) {
    console.error(`[AdminProducts] PUT /:id (${req.params.id}) error:`, error);
    return res.status(500).json({
      success: false,
      message: "Failed to update coin pack: " + (error.message || "Server error"),
    });
  }
});

/**
 * PATCH /api/admin/products/:id/status
 * Toggle or set active/inactive status
 */
router.patch("/:id/status", async (req, res) => {
  try {
    const lookup = getProductLookupQuery(req.params.id, 1);
    const existingCheck = await pool.query(
      `SELECT id, product_id, title, is_active FROM products WHERE ${lookup.sql} LIMIT 1`,
      [lookup.value]
    );

    if (existingCheck.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: `Coin pack '${req.params.id}' not found`,
      });
    }

    const current = existingCheck.rows[0];
    let nextStatus;
    if (typeof req.body.isActive === "boolean") {
      nextStatus = req.body.isActive;
    } else if (typeof req.body.is_active === "boolean") {
      nextStatus = req.body.is_active;
    } else {
      nextStatus = !current.is_active;
    }

    const updateRes = await pool.query(
      `UPDATE products SET is_active = $1, updated_at = NOW() WHERE id = $2 RETURNING *;`,
      [nextStatus, current.id]
    );

    const updated = updateRes.rows[0];

    // Synchronize active state with Google Play Store
    try {
      if (nextStatus) {
        await activatePlayStoreProduct(current.product_id);
      } else {
        await deactivatePlayStoreProduct(current.product_id);
      }
    } catch (playToggleErr) {
      console.warn(`[AdminProducts] Google Play status toggle sync skipped/failed for ${current.product_id}:`, playToggleErr.message);
    }

    return res.status(200).json({
      success: true,
      message: `Coin pack '${current.title}' is now ${nextStatus ? "Active" : "Deactivated"}.`,
      product: formatProduct(updated),
    });
  } catch (error) {
    console.error(`[AdminProducts] PATCH /:id/status (${req.params.id}) error:`, error);
    return res.status(500).json({
      success: false,
      message: "Failed to update status: " + (error.message || "Server error"),
    });
  }
});

/**
 * DELETE /api/admin/products/:id
 * Delete a coin pack from catalog and delete/deactivate on Google Play.
 * Only deletes from database when Google Play removal/deactivation succeeds, ensuring strict sync.
 */
router.delete("/:id", async (req, res) => {
  try {
    const lookup = getProductLookupQuery(req.params.id, 1);
    const existingCheck = await pool.query(
      `SELECT id, product_id, title, play_store_status FROM products WHERE ${lookup.sql} LIMIT 1`,
      [lookup.value]
    );

    if (existingCheck.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: `Coin pack '${req.params.id}' not found`,
      });
    }

    const current = existingCheck.rows[0];

    // 1. Remove or Deactivate on Google Play Store first
    let playStoreResult = { action: "skipped", message: "Product was not synced to Google Play" };
    try {
      playStoreResult = await removePlayStoreProduct(current.product_id);
      console.log(`[AdminProducts] Google Play removal result for '${current.product_id}':`, playStoreResult);
    } catch (playErr) {
      console.error(`[AdminProducts] Google Play removal failed for '${current.product_id}':`, playErr.message);

      // If the product was previously synced to Google Play and Google Play rejects removal,
      // DO NOT delete from DB to prevent out-of-sync state!
      if (current.play_store_status === "synced") {
        return res.status(502).json({
          success: false,
          message: `Cannot delete coin pack: Failed to remove/deactivate on Google Play Console (${playErr.message}). Product kept in database to prevent catalog mismatch.`,
        });
      }
      // If it was never synced ('pending' or 'failed'), we log and allow DB deletion
    }

    // 2. Delete from PostgreSQL database once Google Play is in sync
    await pool.query(`DELETE FROM products WHERE id = $1`, [current.id]);

    return res.status(200).json({
      success: true,
      message: `Coin pack '${current.title}' (${current.product_id}) deleted from database. Google Play status: ${playStoreResult.action}.`,
      googlePlayResult: playStoreResult,
      deletedId: current.id,
      deletedSku: current.product_id,
    });
  } catch (error) {
    console.error(`[AdminProducts] DELETE /:id (${req.params.id}) error:`, error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete coin pack: " + (error.message || "Server error"),
    });
  }
});

/**
 * POST /api/admin/products/:id/sync
 * Manually synchronize a coin pack with Google Play Developer Monetization API
 */
router.post("/:id/sync", async (req, res) => {
  try {
    const lookup = getProductLookupQuery(req.params.id, 1);
    const existingCheck = await pool.query(
      `SELECT * FROM products WHERE ${lookup.sql} LIMIT 1`,
      [lookup.value]
    );

    if (existingCheck.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: `Coin pack '${req.params.id}' not found`,
      });
    }

    const product = existingCheck.rows[0];

    try {
      await upsertPlayStoreProduct({
        productId: product.product_id,
        title: product.title,
        description: product.description,
        sellingPrice: product.selling_price,
        currency: product.currency || "INR",
        tag: product.tag,
      });

      await activatePlayStoreProduct(product.product_id);

      const updateRes = await pool.query(
        `UPDATE products SET play_store_status = 'synced', play_store_error = NULL, updated_at = NOW() WHERE id = $1 RETURNING *;`,
        [product.id]
      );

      return res.status(200).json({
        success: true,
        message: `Product '${product.product_id}' successfully synced and activated on Google Play Console!`,
        product: formatProduct(updateRes.rows[0]),
      });
    } catch (syncErr) {
      console.error(`[AdminProducts] Google Play API Error for ${product.product_id}:`, syncErr?.response?.data || syncErr.message);
      const errMsg = syncErr?.response?.data?.error?.message || syncErr.message || "Failed to sync to Google Play Store";

      const updateFailedRes = await pool.query(
        `UPDATE products SET play_store_status = 'failed', play_store_error = $1, updated_at = NOW() WHERE id = $2 RETURNING *;`,
        [errMsg, product.id]
      );

      return res.status(502).json({
        success: false,
        message: `Google Play sync failed: ${errMsg}`,
        product: formatProduct(updateFailedRes.rows[0]),
      });
    }
  } catch (error) {
    console.error(`[AdminProducts] POST /:id/sync error:`, error);
    return res.status(500).json({
      success: false,
      message: "Internal error during Google Play sync: " + (error.message || "Server error"),
    });
  }
});

/**
 * POST /api/admin/products/sync-all
 * Synchronize all active coin packs with Google Play Console
 */
router.post("/sync-all", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM products WHERE is_active = TRUE ORDER BY coins ASC`
    );

    const products = result.rows;
    if (products.length === 0) {
      return res.status(200).json({
        success: true,
        message: "No active coin packs found to sync",
        syncedCount: 0,
        failedCount: 0,
        products: [],
      });
    }

    let syncedCount = 0;
    let failedCount = 0;
    const syncedProducts = [];

    for (const prod of products) {
      try {
        await upsertPlayStoreProduct({
          productId: prod.product_id,
          title: prod.title,
          description: prod.description,
          sellingPrice: prod.selling_price,
          currency: prod.currency || "INR",
          tag: prod.tag,
        });
        await activatePlayStoreProduct(prod.product_id);

        const updateRes = await pool.query(
          `UPDATE products SET play_store_status = 'synced', play_store_error = NULL, updated_at = NOW() WHERE id = $1 RETURNING *;`,
          [prod.id]
        );
        syncedCount++;
        syncedProducts.push(formatProduct(updateRes.rows[0]));
      } catch (err) {
        failedCount++;
        const errMsg = err?.response?.data?.error?.message || err.message || "Google Play sync failed";
        const updateFailed = await pool.query(
          `UPDATE products SET play_store_status = 'failed', play_store_error = $1, updated_at = NOW() WHERE id = $2 RETURNING *;`,
          [errMsg, prod.id]
        );
        syncedProducts.push(formatProduct(updateFailed.rows[0]));
      }
    }

    return res.status(200).json({
      success: true,
      message: `Sync completed: ${syncedCount} synced, ${failedCount} failed`,
      syncedCount,
      failedCount,
      products: syncedProducts,
    });
  } catch (error) {
    console.error("[AdminProducts] POST /sync-all error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to sync all products: " + (error.message || "Server error"),
    });
  }
});

module.exports = router;
