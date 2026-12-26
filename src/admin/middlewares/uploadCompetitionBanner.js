// src/admin/middlewares/uploadCompetitionBanner.js
const multer = require("multer");

const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
];

const BANNER_FIELD_NAMES = [
  "background_image",
  "banner",
  "banner_image",
  "image",
  "file",
];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB max
  },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_IMAGE_MIME_TYPES.includes((file.mimetype || "").toLowerCase())) {
      cb(null, true);
    } else {
      cb(
        new Error(
          "Invalid file type. Only JPEG, PNG, and WEBP images are allowed for competition banners."
        ),
        false
      );
    }
  },
});

function uploadCompetitionBanner(req, res, next) {
  // Skip multipart parsing for standard JSON requests (e.g. status-only PATCH)
  if (!req.is("multipart/form-data")) {
    return next();
  }

  upload.any()(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({
        success: false,
        message: `Upload error: ${err.message}`,
        code: "UPLOAD_ERROR",
      });
    }

    if (err) {
      return res.status(400).json({
        success: false,
        message: err.message,
        code: "INVALID_FILE_TYPE",
      });
    }

    if (req.files && req.files.length > 0) {
      req.file =
        req.files.find((f) => BANNER_FIELD_NAMES.includes(f.fieldname)) ||
        req.files[0];
    }

    next();
  });
}

module.exports = uploadCompetitionBanner;
