const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");

router.post("/", authorization, async (req, res) => {
  try {
    const { latitude, longitude } = req.body;

    // ============================================================
    // VALIDATE COORDINATES
    // ============================================================

    if (
      latitude === undefined ||
      longitude === undefined ||
      latitude === null ||
      longitude === null
    ) {
      return res.status(400).json({
        success: false,
        message: "Latitude and longitude are required",
      });
    }

    const lat = Number(latitude);
    const lng = Number(longitude);

    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng)
    ) {
      return res.status(400).json({
        success: false,
        message: "Latitude and longitude must be valid numbers",
      });
    }

    if (lat < -90 || lat > 90) {
      return res.status(400).json({
        success: false,
        message: "Invalid latitude",
      });
    }

    if (lng < -180 || lng > 180) {
      return res.status(400).json({
        success: false,
        message: "Invalid longitude",
      });
    }

    // ============================================================
    // GET USER FROM AUTHORIZATION MIDDLEWARE
    // ============================================================

    const userId = req.user.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    // ============================================================
    // GOOGLE GEOCODING API
    // ============================================================

    if (!process.env.GOOGLE_API_KEY) {
      console.error("GOOGLE_API_KEY is not configured");

      return res.status(500).json({
        success: false,
        message: "Google API is not configured",
      });
    }

    const googleUrl =
      `https://maps.googleapis.com/maps/api/geocode/json` +
      `?latlng=${lat},${lng}` +
      `&key=${process.env.GOOGLE_API_KEY}`;

    const googleResponse = await fetch(googleUrl);

    if (!googleResponse.ok) {
      console.error(
        "Google API HTTP error:",
        googleResponse.status
      );

      return res.status(502).json({
        success: false,
        message: "Unable to get location information",
      });
    }

    const googleData = await googleResponse.json();

    if (googleData.status !== "OK") {
      console.error(
        "Google Geocoding error:",
        googleData.status,
        googleData.error_message
      );

      return res.status(400).json({
        success: false,
        message: "Unable to determine city and country",
      });
    }

    // ============================================================
    // EXTRACT CITY + COUNTRY
    // ============================================================

    let city = null;
    let country = null;

    const addressComponents =
      googleData.results?.[0]?.address_components || [];

    for (const component of addressComponents) {
      const types = component.types || [];

      if (
        types.includes("locality")
      ) {
        city = component.long_name;
      }

      if (
        types.includes("country")
      ) {
        country = component.long_name;
      }
    }

    // Some locations don't have "locality".
    // Fall back to administrative_area_level_2.
    if (!city) {
      for (const component of addressComponents) {
        const types = component.types || [];

        if (
          types.includes(
            "administrative_area_level_2"
          )
        ) {
          city = component.long_name;
          break;
        }
      }
    }

    if (!city || !country) {
      return res.status(400).json({
        success: false,
        message: "Could not determine city and country",
      });
    }

    const location = `${city}, ${country}`;

    // ============================================================
    // UPDATE USER
    // ============================================================

    const result = await pool.query(
      `
      UPDATE users
      SET
        latitude = $1,
        longitude = $2,
        location = $3,
        updated_on = NOW()
      WHERE user_id = $4
      RETURNING
        user_id,
        latitude,
        longitude,
        location
      `,
      [
        lat,
        lng,
        location,
        userId,
      ]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // ============================================================
    // RESPONSE
    // ============================================================

    return res.status(200).json({
      success: true,
      message: "Location updated successfully",
      location: result.rows[0],
    });

  } catch (error) {
    console.error(
      "Update location error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to update location",
    });
  }
});

module.exports = router;