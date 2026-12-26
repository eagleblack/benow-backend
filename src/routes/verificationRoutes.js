const express = require("express");
const { PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");

const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const uploadAudio = require("../middlewares/upload");
const s3 = require("../utils/s3");

router.post(
  "/",
  authorization,
  uploadAudio.single("audio"),
  async (req, res) => {
    const client = await pool.connect();

    let uploadedKey = null;

    try {
      const userId = req.user?.userId;
      const gender = req.body?.gender?.trim();

      if (!userId) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      if (!gender) {
        return res.status(400).json({
          success: false,
          error: "Gender is required",
        });
      }

      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: "Audio file is required",
        });
      }

      const extension =
        req.file.originalname.split(".").pop() || "m4a";

      uploadedKey = `verification/${userId}/${Date.now()}.${extension}`;

      // Start DB transaction
      await client.query("BEGIN");

      // Update gender
      const userResult = await client.query(
        `
            UPDATE users
    SET gender = $1,
        has_added_verification_request = TRUE,
        updated_on = NOW()
    WHERE user_id = $2
    RETURNING user_id, gender, has_added_verification_request
        `,
        [gender, userId]
      );

      if (userResult.rowCount === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          success: false,
          error: "User not found",
        });
      }

      // Upload audio to S3
      await s3.send(
        new PutObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET,
          Key: uploadedKey,
          Body: req.file.buffer,
          ContentType: req.file.mimetype,
        })
      );

      const audioUrl = `https://${process.env.AWS_S3_BUCKET}.s3.${
        process.env.AWS_REGION || "ap-south-1"
      }.amazonaws.com/${uploadedKey}`;

      // Create verification request
      const verificationResult = await client.query(
        `
        INSERT INTO verification_requests (
          user_id,
          audio_url
        )
        VALUES ($1, $2)
        RETURNING
          id,
          user_id,
          audio_url,
          status,
          rejection_reason,
          verified_at,
          created_at
        `,
        [userId, audioUrl]
      );

      // Commit
      await client.query("COMMIT");

      return res.status(201).json({
        success: true,
        message: "Verification request submitted successfully",
        verification: verificationResult.rows[0],
      });
    } catch (error) {
      await client.query("ROLLBACK");

      // Remove S3 file if DB transaction failed
      if (uploadedKey) {
        try {
          await s3.send(
            new DeleteObjectCommand({
              Bucket: process.env.AWS_S3_BUCKET,
              Key: uploadedKey,
            })
          );
        } catch (s3Error) {
          console.error(
            "Failed to cleanup S3 verification audio:",
            s3Error
          );
        }
      }

      console.error("Verification upload error:", error);

      return res.status(500).json({
        success: false,
        error: "Failed to submit verification",
      });
    } finally {
      client.release();
    }
  }
);

module.exports = router;