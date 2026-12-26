// src/admin/scripts/seedAdmin.js
require("dotenv").config();
const pool = require("../../config/db");
const { hashPassword } = require("../utils/passwordHelper");
const { initAdminTables } = require("../models/adminSchema");

async function seedAdmin() {
  const email = (process.argv[2] || process.env.INITIAL_ADMIN_EMAIL || "admin@benow.app").toLowerCase().trim();
  const password = process.argv[3] || process.env.INITIAL_ADMIN_PASSWORD || "benow@admin2026";
  const name = process.argv[4] || "Nikhil Admin";
  const adminId = "ADM-001";

  try {
    // Ensure tables exist
    await initAdminTables();

    const hashedPassword = await hashPassword(password);

    const query = `
      INSERT INTO admins (admin_id, name, email, password_hash, role, is_active)
      VALUES ($1, $2, $3, $4, 'superadmin', TRUE)
      ON CONFLICT (email) 
      DO UPDATE SET 
        password_hash = EXCLUDED.password_hash,
        name = EXCLUDED.name,
        is_active = TRUE,
        updated_at = NOW()
      RETURNING id, admin_id, name, email, role;
    `;

    const result = await pool.query(query, [adminId, name, email, hashedPassword]);
    const seeded = result.rows[0];

    console.log("=========================================");
    console.log("✅ Superadmin seeded successfully!");
    console.log(`   Admin ID : ${seeded.admin_id}`);
    console.log(`   Name     : ${seeded.name}`);
    console.log(`   Email    : ${seeded.email}`);
    console.log(`   Password : ${password}`);
    console.log(`   Role     : ${seeded.role}`);
    console.log("=========================================");
  } catch (err) {
    console.error("❌ Seeding admin failed:", err);
  } finally {
    await pool.end();
  }
}

seedAdmin();
