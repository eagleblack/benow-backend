
const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const upload = require("../middlewares/uploadProfilePic");

const crypto = require("crypto");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const s3 = require("../utils/s3");

const fs = require("fs");
const sharp = require("sharp");
const BUCKET_NAME = process.env.AWS_S3_BUCKET;
const AWS_REGION = process.env.AWS_REGION;
router.post(
  "/",
  authorization,
  upload.single("avatar"),
  async (req, res) => {
    try {
      const userId = req.user?.userId;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized",
        });
      }

      console.log("Updating user:", userId);
      console.log("Request body:", req.body);
      console.log("Uploaded file:", req.file);

      /*
       * -----------------------------------------
       * 1. Get current user
       * -----------------------------------------
       */
      const currentUserResult = await pool.query(
        `
        SELECT *
        FROM users
        WHERE user_id = $1
        `,
        [userId]
      );

      if (currentUserResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "User not found",
        });
      }

      /*
       * -----------------------------------------
       * 2. Prepare fields
       * -----------------------------------------
       */

      const {
        name,
        bio,
        location,
        interests,
        languages,
        zodiac,
      } = req.body;

      const updates = [];
      const values = [];
      let parameterIndex = 1;

      /*
       * -----------------------------------------
       * 3. Normal text fields
       * -----------------------------------------
       */

      if (name !== undefined) {
        updates.push(`name = $${parameterIndex}`);
        values.push(name);
        parameterIndex++;
      }

      if (bio !== undefined) {
        updates.push(`bio = $${parameterIndex}`);
        values.push(bio);
        parameterIndex++;
      }

      if (location !== undefined) {
        updates.push(`location = $${parameterIndex}`);
        values.push(location);
        parameterIndex++;
      }

      if (zodiac !== undefined) {
        updates.push(`zodiac = $${parameterIndex}`);
        values.push(zodiac);
        parameterIndex++;
      }

      /*
       * -----------------------------------------
       * 4. interests
       *
       * Client sends:
       * '["Swimming","Playing"]'
       *
       * PostgreSQL expects:
       * text[]
       * -----------------------------------------
       */

      if (interests !== undefined) {
        let parsedInterests = interests;

        if (typeof interests === "string") {
          try {
            parsedInterests = JSON.parse(interests);
          } catch (error) {
            return res.status(400).json({
              success: false,
              message: "Invalid interests format",
            });
          }
        }

        if (!Array.isArray(parsedInterests)) {
          return res.status(400).json({
            success: false,
            message: "Interests must be an array",
          });
        }

        updates.push(`interests = $${parameterIndex}`);
        values.push(parsedInterests);
        parameterIndex++;
      }

      /*
       * -----------------------------------------
       * 5. languages
       *
       * Client sends:
       * '["Hindi","English"]'
       * -----------------------------------------
       */

      if (languages !== undefined) {
        let parsedLanguages = languages;

        if (typeof languages === "string") {
          try {
            parsedLanguages = JSON.parse(languages);
          } catch (error) {
            return res.status(400).json({
              success: false,
              message: "Invalid languages format",
            });
          }
        }

        if (!Array.isArray(parsedLanguages)) {
          return res.status(400).json({
            success: false,
            message: "Languages must be an array",
          });
        }

        updates.push(`languages = $${parameterIndex}`);
        values.push(parsedLanguages);
        parameterIndex++;
      }

      /*
       * -----------------------------------------
       * 6. Upload avatar if provided
       * -----------------------------------------
       */

      if (req.file) {
        const originalPath = req.file.path;

        try {
          console.log("Processing avatar:", originalPath);

          const buffer = await sharp(originalPath)
            .resize(200, 200, {
              fit: "inside",
            })
            .toBuffer();

          const fileExt =
            req.file.originalname
              .split(".")
              .pop()
              ?.toLowerCase() || "jpg";

          const key = `benow/${userId}/profile/${crypto
            .randomBytes(16)
            .toString("hex")}.${fileExt}`;

          console.log("Uploading avatar to S3...");
          console.log("S3 key:", key);

          await s3.send(
            new PutObjectCommand({
              Bucket: BUCKET_NAME,
              Key: key,
              Body: buffer,
              ContentType: req.file.mimetype,
            })
          );

          const mediaUrl =
            `https://${BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${key}`;


          updates.push(`profile_image = $${parameterIndex}`);
          values.push(mediaUrl);
          parameterIndex++;

          // Delete temporary local file
          if (fs.existsSync(originalPath)) {
            fs.unlinkSync(originalPath);
          }
        } catch (uploadError) {
          // Try to remove temporary file even if upload fails
          if (req.file?.path && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
          }

          throw uploadError;
        }
      }

      /*
       * -----------------------------------------
       * 7. Nothing to update
       * -----------------------------------------
       */

      if (updates.length === 0) {
        return res.status(400).json({
          success: false,
          message: "No profile fields were provided",
        });
      }

      /*
       * -----------------------------------------
       * 8. Always update updated_on
       * -----------------------------------------
       */

      updates.push(`updated_on = NOW()`);

      /*
       * -----------------------------------------
       * 9. Update database
       * -----------------------------------------
       */

      values.push(userId);

      const updateQuery = `
        UPDATE users
        SET ${updates.join(", ")}
        WHERE user_id = $${parameterIndex}
        RETURNING
          id,
          user_id,
          phone_number,
          created_on,
          updated_on,
          name,
          bio,
          profile_image,
          interests,
          languages,
          location,
          zodiac
      `;

      console.log("Executing update query");

      const result = await pool.query(updateQuery, values);

      /*
       * -----------------------------------------
       * 10. Return complete updated userData
       * -----------------------------------------
       */

      const userData = result.rows[0];


      return res.status(200).json({
        success: true,
        message: "Profile updated successfully",
        userData,
      });
    } catch (error) {
      console.error("=================================");
      console.error("ERROR UPDATING PROFILE");
      console.error(error);
      console.error("=================================");

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }
);

module.exports = router
