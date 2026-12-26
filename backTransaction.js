require("dotenv").config();
const pool = require("./src/config/db");

/**
 * Migration Script: backTransaction.js
 * 
 * Takes all existing users who have NOT yet received the welcome bonus,
 * updates their total_coins (+1000), and records a coin_transactions entry.
 * 
 * Can be run via: `node backTransaction.js` or `node backTrnasction.js`
 */
async function backfillTransactions() {
  const client = await pool.connect();
  console.log("==================================================");
  console.log("🚀 Starting Backfill: 1000 Welcome Coins to Existing Users");
  console.log("==================================================");

  try {
   

    // 2. Fetch users who do not have a welcome bonus record yet
    const usersRes = await client.query(`
      SELECT u.user_id, u.phone_number, COALESCE(u.total_coins, 0) AS current_coins
      FROM users u
      WHERE NOT EXISTS (
        SELECT 1 FROM coin_transactions ct
        WHERE ct.user_id = u.user_id
          AND ct.type = 'APP_BONUS'
          AND ct.description ILIKE '%welcome bonus%'
      )
      ORDER BY u.created_on ASC
    `);

    const usersToBackfill = usersRes.rows;
    console.log(`ℹ️  Found ${usersToBackfill.length} user(s) eligible for welcome bonus backfill.\n`);

    if (usersToBackfill.length === 0) {
      console.log("✅ All existing users already have the welcome bonus transaction. Nothing to do.");
      return;
    }

    let successCount = 0;
    let errorCount = 0;

    for (const u of usersToBackfill) {
      try {
        await client.query("BEGIN");

        // Update user coins by +1000
        const updateRes = await client.query(
          `
          UPDATE users
          SET total_coins = COALESCE(total_coins, 0) + 1000
          WHERE user_id = $1
          RETURNING total_coins
          `,
          [u.user_id]
        );

        const newBalance = updateRes.rows[0].total_coins;

        // Insert coin transaction entry
        await client.query(
          `
          INSERT INTO coin_transactions (
            user_id,
            type,
            coins,
            balance_after,
            description,
            status
          ) VALUES ($1, 'APP_BONUS', 1000, $2, 'Welcome bonus for signup', 'COMPLETED')
          `,
          [u.user_id, newBalance]
        );

        await client.query("COMMIT");
        successCount++;
        console.log(
          `[✓] User ${u.user_id} (${u.phone_number || "no phone"}): ${u.current_coins} -> ${newBalance} coins`
        );
      } catch (err) {
        await client.query("ROLLBACK");
        errorCount++;
        console.error(`[✗] Failed to update user ${u.user_id}:`, err.message);
      }
    }

    console.log("\n==================================================");
    console.log(`🎉 Backfill Complete!`);
    console.log(`   Success: ${successCount}`);
    console.log(`   Failed:  ${errorCount}`);
    console.log("==================================================");
  } catch (error) {
    console.error("❌ Fatal error during backfill:", error);
  } finally {
    client.release();
    await pool.end();
  }
}

backfillTransactions();
