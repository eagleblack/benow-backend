const jwt = require("jsonwebtoken");

function verifySocketToken(token) {
  if (!token) {
    const err = new Error("Unauthorized");
    err.code = "NO_TOKEN";
    throw err;
  }

  try {
    return jwt.verify(token, process.env.ACCESS_TOKEN_SECRET);
  } catch (err) {
    const error = new Error("Unauthorized");

    if (err.name === "TokenExpiredError") {
      error.code = "TOKEN_EXPIRED";
    } else {
      error.code = "INVALID_TOKEN";
    }

    throw error;
  }
}

module.exports = verifySocketToken;