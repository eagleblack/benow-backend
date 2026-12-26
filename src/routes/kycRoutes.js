const express = require("express");
const { PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");

const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const s3 = require("../utils/s3");

const BUCKET_NAME = process.env.AWS_S3_BUCKET;
const AWS_REGION = process.env.AWS_REGION || "ap-south-1";

// Multer memory storage configuration for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB maximum
  },
  fileFilter: (req, file, cb) => {
    const allowedMimeTypes = [
      "image/jpeg",
      "image/png",
      "image/jpg",
      "image/webp",
      "application/pdf",
    ];

    if (
      allowedMimeTypes.includes(file.mimetype) ||
      file.mimetype.startsWith("image/")
    ) {
      cb(null, true);
    } else {
      cb(
        new Error(
          "Invalid file type. Only JPEG, PNG, WEBP, and PDF files are allowed for PAN card."
        ),
        false
      );
    }
  },
});

// Middleware to gracefully handle single or multiple field names for PAN image
const uploadPanImageMiddleware = (req, res, next) => {
  upload.any()(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({
        success: false,
        message: `Upload error: ${err.message}`,
      });
    } else if (err) {
      return res.status(400).json({
        success: false,
        message: err.message,
      });
    }

    if (req.files && req.files.length > 0) {
      req.file =
        req.files.find((f) =>
          ["pan_image", "pan_card_image", "image", "file"].includes(f.fieldname)
        ) || req.files[0];
    }

    next();
  });
};

// Helper function to safely delete uploaded S3 object if database transaction fails
async function deleteS3Object(key) {
  if (!key) return;
  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: BUCKET_NAME,
        Key: key,
      })
    );
  } catch (error) {
    console.error(`Failed to clean up S3 object [${key}]:`, error);
  }
}

/**
 * ============================================================
 * SUBMIT KYC DETAILS
 * POST /kyc or POST /kyc/submit
 * ============================================================
 * Accepts:
 *   - multipart/form-data with fields:
 *       account_holder_name, account_number, ifsc_code, pan_card
 *   - file:
 *       pan_image
 *
 * Flow:
 *   1. Validate user authentication & input data
 *   2. Upload PAN image buffer to S3 and generate public URL
 *   3. Open database transaction:
 *       a. Verify user existence
 *       b. Check for duplicate PAN card with other users
 *       c. Insert or update user_kyc record
 *       d. Update users table: is_kyc_added = TRUE
 *       e. Commit transaction
 *   4. Rollback and delete uploaded S3 file on failure
 */
router.post(
  ["/", "/submit"],
  authorization,
  uploadPanImageMiddleware,
  async (req, res) => {
    const userId = req.user?.userId || req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: User ID missing from token",
      });
    }

    const {
      account_holder_name,
      account_number,
      ifsc_code,
      pan_card,
    } = req.body || {};

    // 1. Basic field validations
    if (!account_holder_name || typeof account_holder_name !== "string" || !account_holder_name.trim()) {
      return res.status(400).json({
        success: false,
        message: "account_holder_name is required",
      });
    }

    if (!account_number || typeof account_number !== "string" || !account_number.trim()) {
      return res.status(400).json({
        success: false,
        message: "account_number is required",
      });
    }

    if (!ifsc_code || typeof ifsc_code !== "string" || !ifsc_code.trim()) {
      return res.status(400).json({
        success: false,
        message: "ifsc_code is required",
      });
    }

    if (!pan_card || typeof pan_card !== "string" || !pan_card.trim()) {
      return res.status(400).json({
        success: false,
        message: "pan_card is required",
      });
    }

    const cleanHolderName = account_holder_name.trim();
    const cleanAccountNumber = account_number.trim();
    const cleanIfsc = ifsc_code.trim().toUpperCase();
    const cleanPan = pan_card.trim().toUpperCase();

    // Validate IFSC code length
    if (cleanIfsc.length !== 11) {
      return res.status(400).json({
        success: false,
        message: "ifsc_code must be exactly 11 characters",
      });
    }

    // Validate PAN card length and Indian PAN format (5 letters, 4 numbers, 1 letter)
    const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
    if (cleanPan.length !== 10 || !panRegex.test(cleanPan)) {
      return res.status(400).json({
        success: false,
        message: "Invalid PAN card format. Expected 10 alphanumeric characters (e.g. ABCDE1234F)",
      });
    }

    // 2. Validate PAN card image file
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        success: false,
        message: "PAN card image file is required under field 'pan_image'",
      });
    }

    let uploadedKey = null;

    try {
      // 3. Upload PAN Card Image to S3
      const ext = path.extname(req.file.originalname || "").toLowerCase() || ".jpg";
      const cleanExt = ext.startsWith(".") ? ext : `.${ext}`;
      const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
      uploadedKey = `kyc/${userId}/pan-${uniqueSuffix}${cleanExt}`;

      await s3.send(
        new PutObjectCommand({
          Bucket: BUCKET_NAME,
          Key: uploadedKey,
          Body: req.file.buffer,
          ContentType: req.file.mimetype || "image/jpeg",
        })
      );

      const panImageUrl = `https://${BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${uploadedKey}`;

      // 4. Database Transaction
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        // Step 4a: Verify user exists
        const userCheck = await client.query(
          `SELECT user_id, is_kyc_added FROM users WHERE user_id = $1 FOR UPDATE`,
          [userId]
        );

        if (userCheck.rowCount === 0) {
          await client.query("ROLLBACK");
          await deleteS3Object(uploadedKey);
          return res.status(404).json({
            success: false,
            message: "User not found",
          });
        }

        // Step 4b: Ensure PAN card is not already registered by ANOTHER user
        const panCheck = await client.query(
          `SELECT id, user_id FROM user_kyc WHERE pan_card = $1 AND user_id != $2`,
          [cleanPan, userId]
        );

        if (panCheck.rowCount > 0) {
          await client.query("ROLLBACK");
          await deleteS3Object(uploadedKey);
          return res.status(409).json({
            success: false,
            message: "This PAN card number is already registered with another account",
          });
        }

        // Step 4c: Check for existing KYC record for this user
        const existingKyc = await client.query(
          `SELECT id, kyc_status, pan_image_url FROM user_kyc WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [userId]
        );

        let kycRecord;

        if (existingKyc.rowCount > 0) {
          const currentStatus = existingKyc.rows[0].kyc_status;

          if (currentStatus === "VERIFIED") {
            await client.query("ROLLBACK");
            await deleteS3Object(uploadedKey);
            return res.status(409).json({
              success: false,
              message: "KYC details are already verified for this user",
            });
          }

          // Update existing pending or rejected record
          const updateResult = await client.query(
            `
            UPDATE user_kyc
            SET account_holder_name = $1,
                account_number = $2,
                ifsc_code = $3,
                pan_card = $4,
                pan_image_url = $5,
                kyc_status = 'PENDING',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $6
            RETURNING *
            `,
            [
              cleanHolderName,
              cleanAccountNumber,
              cleanIfsc,
              cleanPan,
              panImageUrl,
              existingKyc.rows[0].id,
            ]
          );
          kycRecord = updateResult.rows[0];
        } else {
          // Insert new KYC record
          const insertResult = await client.query(
            `
            INSERT INTO user_kyc (
              user_id,
              account_holder_name,
              account_number,
              ifsc_code,
              pan_card,
              pan_image_url,
              kyc_status
            )
            VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
            RETURNING *
            `,
            [
              userId,
              cleanHolderName,
              cleanAccountNumber,
              cleanIfsc,
              cleanPan,
              panImageUrl,
            ]
          );
          kycRecord = insertResult.rows[0];
        }

        // Step 4d: Update users table is_kyc_added = TRUE in the same transaction
        await client.query(
          `
          UPDATE users
          SET is_kyc_added = TRUE
          WHERE user_id = $1
          `,
          [userId]
        );

        // Step 4e: Commit transaction
        await client.query("COMMIT");

        return res.status(201).json({
          success: true,
          message: "KYC details submitted successfully",
          kyc: kycRecord,
        });
      } catch (dbError) {
        await client.query("ROLLBACK");
        await deleteS3Object(uploadedKey);

        if (dbError.code === "23505") {
          return res.status(409).json({
            success: false,
            message: "A record with this PAN card already exists",
          });
        }

        console.error("Database transaction error in KYC submission:", dbError);
        return res.status(500).json({
          success: false,
          message: "Database transaction failed while saving KYC details",
          error: dbError.message,
        });
      } finally {
        client.release();
      }
    } catch (uploadOrServerError) {
      await deleteS3Object(uploadedKey);
      console.error("KYC submission error:", uploadOrServerError);
      return res.status(500).json({
        success: false,
        message: "Failed to upload KYC document or submit details",
        error: uploadOrServerError.message,
      });
    }
  }
);

/**
 * ============================================================
 * GET KYC DETAILS FOR USER
 * GET /kyc
 * GET /kyc/:userId
 * GET /kyc/user/:userId
 * ============================================================
 * Retrieves the KYC record for the authenticated user, or for the specified userId.
 */
router.get("/", authorization, async (req, res) => {
  try {
    const targetUserId = req.user?.userId 

    if (!targetUserId) {
      return res.status(400).json({
        success: false,
        message: "User ID is required",
      });
    }

    const result = await pool.query(
      `
      SELECT 
        id,
        user_id,
        account_holder_name,
        account_number,
        ifsc_code,
        pan_card,
        pan_image_url,
        kyc_status,
        created_at,
        updated_at
      FROM user_kyc
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [targetUserId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: "KYC details not found for this user",
        kyc: null,
      });
    }

    return res.status(200).json({
      success: true,
      kyc: result.rows[0],
    });
  } catch (error) {
    console.error("Error fetching user KYC details:", error);

    if (error.code === "22P02") {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID format",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching KYC details",
      error: error.message,
    });
  }
});

module.exports = router;
