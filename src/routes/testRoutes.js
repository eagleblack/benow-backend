const express = require("express");
const jwt = require("jsonwebtoken");

const router = express.Router();
const authorization = require("../middlewares/auth");

router.get("/test",authorization, (req, res) => {
    console.log("User info from token:", req.user.userId); // Log the user info from the token
    res.status(200).json({ message: "This is a test route", userId: req.user.userId });
});
module.exports = router;