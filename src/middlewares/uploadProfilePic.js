const multer = require("multer");
const path = require("path");
const fs = require("fs");

// ✅ Ensure uploads/story folder exists
const storyDir = path.join(__dirname, "..", "uploads", "profilePic");
if (!fs.existsSync(storyDir)) {
  fs.mkdirSync(storyDir, { recursive: true });
}

// ✅ Storage config for story uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, storyDir); // save in uploads/story/ folder
  },
  filename: (req, file, cb) => {
    const uniqueName = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueName + path.extname(file.originalname));
  },
});

// ✅ File filter (optional: restrict to images only)
const fileFilter = (req, file, cb) => {
  const allowed = ["image/png", "image/jpeg", "image/webp"];
  if (allowed.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error("Invalid file type"), false);
  }
};

// ✅ Multer instance
const upload = multer({ storage, fileFilter });

module.exports = upload;
