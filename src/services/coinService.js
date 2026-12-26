const pool = require("../config/db");

/**
 * Grant bonus / promotional coins to a user.
 * Supports participating in an existing pg Client transaction or managing its own.
 *
 * @param {Object} params
 * @param {string} params.userId - UUID of the user
 * @param {number} params.coins - Number of coins to award (e.g. 1000)
 * @param {string} params.description - Reason / description of the bonus
 * @param {import('pg').PoolClient} [params.client] - Optional existing transaction client
 * @returns {Promise<{ success: boolean, balanceAfter: number }>}
 */
const grantBonusCoins = async ({ userId, coins, description = "Welcome bonus", client = null }) => {
  const dbClient = client || (await pool.connect());
  const isInternalTransaction = !client;

  try {
    if (isInternalTransaction) {
      await dbClient.query("BEGIN");
    }

    // 1. Update user balance atomically
    const updateRes = await dbClient.query(
      `
      UPDATE users 
      SET total_coins = COALESCE(total_coins, 0) + $1 
      WHERE user_id = $2 
      RETURNING total_coins
      `,
      [coins, userId]
    );

    if (updateRes.rowCount === 0) {
      throw new Error(`User ${userId} not found when awarding bonus coins`);
    }

    const balanceAfter = updateRes.rows[0].total_coins;

    // 2. Insert into coin_transactions ledger
    await dbClient.query(
      `
      INSERT INTO coin_transactions (
        user_id,
        type,
        coins,
        balance_after,
        description,
        status
      ) VALUES ($1, 'APP_BONUS', $2, $3, $4, 'COMPLETED')
      `,
      [userId, coins, balanceAfter, description]
    );

    if (isInternalTransaction) {
      await dbClient.query("COMMIT");
    }

    return { success: true, balanceAfter };
  } catch (err) {
    if (isInternalTransaction) {
      await dbClient.query("ROLLBACK");
    }
    console.error(`[coinService] Error granting bonus coins to user ${userId}:`, err);
    throw err;
  } finally {
    if (isInternalTransaction) {
      dbClient.release();
    }
  }
};

module.exports = {
  grantBonusCoins,
};
