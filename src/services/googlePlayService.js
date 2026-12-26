const path = require("path");
const fs = require("fs");
const { GoogleAuth } = require("google-auth-library");

const SERVICE_ACCOUNT_PATH = path.join(__dirname, "../benow-listing-product.json");
const PACKAGE_NAME = process.env.PLAY_PACKAGE_NAME || "com.benowsocial";
const CURRENCY = process.env.PLAY_BILLING_CURRENCY || "INR";
const PURCHASE_OPTION_ID = "buy-permanent";

let authClientPromise = null;

async function getAuthClient() {
  if (authClientPromise) return authClientPromise;

  authClientPromise = (async () => {
    if (!fs.existsSync(SERVICE_ACCOUNT_PATH)) {
      throw new Error(`Google service account JSON file not found at: ${SERVICE_ACCOUNT_PATH}`);
    }
    const auth = new GoogleAuth({
      keyFile: SERVICE_ACCOUNT_PATH,
      scopes: ["https://www.googleapis.com/auth/androidpublisher"],
    });
    return await auth.getClient();
  })();

  return authClientPromise;
}

function sanitizeProductId(id) {
  return String(id)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, "_")
    .slice(0, 100);
}

/**
 * Sanitize a string into a valid Google Play OfferTag.
 * Google Play OfferTag specifications (RFC-1034):
 * - Must only contain lower-case letters (a-z), numbers (0-9), and hyphens (-)
 * - Max length: 20 characters
 */
function sanitizeOfferTag(str) {
  return String(str || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 20);
}

/**
 * Upserts a one-time coin product in Google Play Monetization.
 * @param {Object} params
 * @param {string} params.productId - Product SKU
 * @param {string} params.title - Product Title
 * @param {string} params.description - Product Description
 * @param {number} params.sellingPrice - Effective purchase price user pays (e.g. 10.00)
 * @param {string} [params.currency] - Currency code (e.g. 'INR')
 * @param {string} [params.tag] - Promotional tag (e.g. 'Popular', 'Best Value')
 * @param {string[]} [params.tags] - Array of tags to sync to Google Play
 */
async function upsertPlayStoreProduct({ productId, title, description, sellingPrice, currency = CURRENCY, tag, tags = [] }) {
  const authClient = await getAuthClient();
  const sanitizedId = sanitizeProductId(productId);
  const finalPrice = Number(sellingPrice);

  if (!Number.isFinite(finalPrice) || finalPrice <= 0) {
    throw new Error("One-time Play Store products cannot be free or zero price.");
  }

  const cleanTitle = String(title || "Coins Pack").slice(0, 55);
  const cleanDesc = String(description || "In-app coins purchase").slice(0, 200);

  const defaultLang = process.env.PLAY_DEFAULT_LANGUAGE || "en-IN";
  const languageCodes = Array.from(new Set([defaultLang, "en-IN", "en-US", "en-GB"]));
  const listings = languageCodes.map((code) => ({
    languageCode: code,
    title: cleanTitle,
    description: cleanDesc,
  }));

  // Prepare Google Play OfferTags [{ tag: "popular" }]
  const rawTags = [];
  if (tag && typeof tag === "string" && tag.trim()) {
    rawTags.push(...tag.split(",").map((t) => t.trim()));
  }
  if (Array.isArray(tags)) {
    rawTags.push(...tags.map((t) => String(t).trim()));
  } else if (typeof tags === "string" && tags.trim()) {
    rawTags.push(...tags.split(",").map((t) => t.trim()));
  }

  const sanitizedOfferTags = Array.from(
    new Set(rawTags.map(sanitizeOfferTag).filter(Boolean))
  )
    .slice(0, 20)
    .map((tagStr) => ({ tag: tagStr }));

  const updateMaskParts = ["listings", "purchaseOptions"];
  if (sanitizedOfferTags.length > 0) {
    updateMaskParts.push("offerTags");
  }

  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}/onetimeproducts/${sanitizedId}?allowMissing=true&updateMask=${updateMaskParts.join(",")}&regionsVersion.version=2025/03`;

  const requestBody = {
    packageName: PACKAGE_NAME,
    productId: sanitizedId,
    listings,
    ...(sanitizedOfferTags.length > 0 ? { offerTags: sanitizedOfferTags } : {}),
    purchaseOptions: [
      {
        purchaseOptionId: PURCHASE_OPTION_ID,
        buyOption: {
          legacyCompatible: true,
          multiQuantityEnabled: false,
        },
        regionalPricingAndAvailabilityConfigs: [
          {
            regionCode: "IN",
            availability: "AVAILABLE",
            price: {
              currencyCode: currency,
              units: Math.floor(finalPrice),
              nanos: Math.round((finalPrice % 1) * 1_000_000_000),
            },
          },
        ],
      },
    ],
    regionsVersion: {
      version: "2025/03",
    },
  };

  await authClient.request({
    method: "PATCH",
    url,
    data: requestBody,
  });

  return { productId: sanitizedId };
}

/**
 * Activates purchase option for the product on Google Play.
 */
async function activatePlayStoreProduct(productId) {
  const authClient = await getAuthClient();
  const sanitizedId = sanitizeProductId(productId);

  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}/oneTimeProducts/${sanitizedId}/purchaseOptions:batchUpdateStates`;

  await authClient.request({
    method: "POST",
    url,
    data: {
      requests: [
        {
          activatePurchaseOptionRequest: {
            productId: sanitizedId,
            packageName: PACKAGE_NAME,
            purchaseOptionId: PURCHASE_OPTION_ID,
          },
        },
      ],
    },
  });

  return true;
}

/**
 * Deactivates purchase option for the product on Google Play.
 */
async function deactivatePlayStoreProduct(productId) {
  const authClient = await getAuthClient();
  const sanitizedId = sanitizeProductId(productId);

  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}/oneTimeProducts/${sanitizedId}/purchaseOptions:batchUpdateStates`;

  await authClient.request({
    method: "POST",
    url,
    data: {
      requests: [
        {
          deactivatePurchaseOptionRequest: {
            productId: sanitizedId,
            packageName: PACKAGE_NAME,
            purchaseOptionId: PURCHASE_OPTION_ID,
          },
        },
      ],
    },
  });

  return true;
}

/**
 * Attempts permanent DELETE on Google Play for a one-time product.
 * If Google Play forbids hard deletion (e.g. because it has purchase history or is in active state),
 * it automatically falls back to deactivating the purchase option so users can never purchase it again.
 *
 * @param {string} productId - Product SKU
 * @returns {Promise<{ action: 'deleted' | 'deactivated' | 'not_found', message: string }>}
 */
async function removePlayStoreProduct(productId) {
  const authClient = await getAuthClient();
  const sanitizedId = sanitizeProductId(productId);

  // 1. Try permanent deletion first via DELETE on oneTimeProducts/{productId}
  const deleteUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}/oneTimeProducts/${sanitizedId}`;

  try {
    await authClient.request({
      method: "DELETE",
      url: deleteUrl,
    });
    return {
      action: "deleted",
      message: `Permanently deleted SKU '${sanitizedId}' from Google Play Console.`,
    };
  } catch (deleteErr) {
    const status = deleteErr?.response?.status || deleteErr?.status;
    if (status === 404) {
      return {
        action: "not_found",
        message: `SKU '${sanitizedId}' does not exist on Google Play Console.`,
      };
    }

    console.warn(
      `[GooglePlay] Permanent DELETE rejected/failed for SKU ${sanitizedId} (${deleteErr.message}). Falling back to deactivation...`
    );

    // 2. Fallback: Deactivate the purchase option so users cannot buy or see it
    try {
      await deactivatePlayStoreProduct(sanitizedId);
      return {
        action: "deactivated",
        message: `SKU '${sanitizedId}' deactivated on Google Play Console (purchases disabled).`,
      };
    } catch (deactivateErr) {
      const deactStatus = deactivateErr?.response?.status || deactivateErr?.status;
      if (deactStatus === 404) {
        return {
          action: "not_found",
          message: `SKU '${sanitizedId}' not found on Google Play Console.`,
        };
      }
      throw new Error(
        deactivateErr?.response?.data?.error?.message || deactivateErr.message || "Failed to remove or deactivate on Google Play"
      );
    }
  }
}

/**
 * Verifies an in-app product purchase with Google Play Developer API.
 * @param {Object} params
 * @param {string} params.productId - Product SKU
 * @param {string} params.purchaseToken - Purchase token from Android client
 * @returns {Promise<Object>} Google purchase object containing purchaseState, orderId, etc.
 */
async function verifyPurchaseProduct({ productId, purchaseToken }) {
  const authClient = await getAuthClient();
  const sanitizedId = sanitizeProductId(productId);
  const token = String(purchaseToken).trim();

  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}/purchases/products/${sanitizedId}/tokens/${encodeURIComponent(token)}`;

  const response = await authClient.request({
    method: "GET",
    url,
  });

  return response.data;
}

/**
 * Consumes an in-app product purchase on Google Play so it can be re-purchased.
 * @param {Object} params
 * @param {string} params.productId - Product SKU
 * @param {string} params.purchaseToken - Purchase token from Android client
 */
async function consumePurchaseProduct({ productId, purchaseToken }) {
  const authClient = await getAuthClient();
  const sanitizedId = sanitizeProductId(productId);
  const token = String(purchaseToken).trim();

  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}/purchases/products/${sanitizedId}/tokens/${encodeURIComponent(token)}:consume`;

  await authClient.request({
    method: "POST",
    url,
  });

  return true;
}

module.exports = {
  upsertPlayStoreProduct,
  activatePlayStoreProduct,
  deactivatePlayStoreProduct,
  removePlayStoreProduct,
  verifyPurchaseProduct,
  consumePurchaseProduct,
};
