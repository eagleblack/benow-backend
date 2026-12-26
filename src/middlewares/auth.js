const jwt = require("jsonwebtoken");

function authenticate(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({ success: false, message: "No token provided",statusCode:401 });
  }

  try {
    const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET);
    req.user = decoded; // e.g., { id, email }
    next();
  } catch (err) {

    return res.status(401).json({ success: false, message: "Invalid or expired token",statusCode:401 });
  }
}

module.exports = authenticate;
