// src/admin/routes/dashboardRoutes.js
const express = require("express");
const router = express.Router();
const pool = require("../../config/db");

/**
 * Helper to calculate Month-over-Month (MoM) percentage change
 */
function calculateMoM(current, previous) {
  const curr = parseFloat(current) || 0;
  const prev = parseFloat(previous) || 0;

  if (prev === 0) {
    if (curr > 0) return { changePercent: "+100%", isPositive: true };
    return { changePercent: "0.0%", isPositive: true };
  }

  const diffPercent = ((curr - prev) / prev) * 100;
  const isPositive = diffPercent >= 0;
  const prefix = isPositive ? "+" : "";

  return {
    changePercent: `${prefix}${diffPercent.toFixed(1)}%`,
    isPositive,
  };
}

/**
 * GET /api/admin/dashboard/overview
 * Query params: range = '7D' | '30D' | '1Y' (default '7D')
 * Returns:
 *   - totalUsers: count, monthlySignups, changePercent, isPositive
 *   - totalCreators: count, pendingVerification, changePercent, isPositive
 *   - totalRevenue: grossInr, successRate, changePercent, isPositive, totalCoinsSold
 *   - chart: array of { label, revenue, coins, transactions }
 */
router.get("/overview", async (req, res) => {
  const range = (req.query.range || "7D").toUpperCase();

  try {
    let interval = "7 days";
    let truncUnit = "day";
    let dateFormat = "DD Mon";

    if (range === "30D") {
      interval = "30 days";
      truncUnit = "day";
      dateFormat = "DD Mon";
    } else if (range === "1Y") {
      interval = "1 year";
      truncUnit = "month";
      dateFormat = "Mon YY";
    }

    // Chart query: Only 'PURCHASED' transactions count as real revenue
    const chartQuery = `
      SELECT 
        TO_CHAR(DATE_TRUNC('${truncUnit}', created_at), '${dateFormat}') AS label,
        DATE_TRUNC('${truncUnit}', created_at) AS sort_key,
        COALESCE(SUM(price_paid), 0)::NUMERIC(10, 2) AS revenue,
        COALESCE(SUM(coins), 0)::BIGINT AS coins,
        COUNT(*)::INT AS transactions
      FROM coin_transactions
      WHERE type = 'PURCHASED'
        AND status = 'COMPLETED'
        AND created_at >= NOW() - INTERVAL '${interval}'
      GROUP BY DATE_TRUNC('${truncUnit}', created_at)
      ORDER BY sort_key ASC;
    `;

    // Execute queries in parallel
    const [usersRes, creatorsRes, revenueRes, chartRes] = await Promise.all([
      // 1. Users KPI (Total, This Month, Previous Month)
      pool.query(`
        SELECT 
          COUNT(*)::INT AS total_count,
          COUNT(*) FILTER (
            WHERE created_on >= DATE_TRUNC('month', CURRENT_TIMESTAMP)
          )::INT AS this_month_signups,
          COUNT(*) FILTER (
            WHERE created_on >= DATE_TRUNC('month', CURRENT_TIMESTAMP - INTERVAL '1 month')
              AND created_on < DATE_TRUNC('month', CURRENT_TIMESTAMP)
          )::INT AS prev_month_signups
        FROM users;
      `),

      // 2. Creators KPI (Total verified, Pending verification, MoM change)
      pool.query(`
        SELECT 
          COUNT(*) FILTER (WHERE is_verified = TRUE)::INT AS total_verified,
          COUNT(*) FILTER (
            WHERE has_added_verification_request = TRUE AND is_verified = FALSE
          )::INT AS pending_verification,
          COUNT(*) FILTER (
            WHERE is_verified = TRUE 
              AND created_on >= DATE_TRUNC('month', CURRENT_TIMESTAMP)
          )::INT AS this_month_creators,
          COUNT(*) FILTER (
            WHERE is_verified = TRUE 
              AND created_on >= DATE_TRUNC('month', CURRENT_TIMESTAMP - INTERVAL '1 month')
              AND created_on < DATE_TRUNC('month', CURRENT_TIMESTAMP)
          )::INT AS prev_month_creators
        FROM users;
      `),

      // 3. Revenue KPI (Gross revenue, This month vs Prev month, Success rate)
      pool.query(`
        SELECT 
          COALESCE(SUM(price_paid) FILTER (
            WHERE type = 'PURCHASED' AND status = 'COMPLETED'
          ), 0)::NUMERIC(12, 2) AS gross_inr,
          COALESCE(SUM(price_paid) FILTER (
            WHERE type = 'PURCHASED' 
              AND status = 'COMPLETED' 
              AND created_at >= DATE_TRUNC('month', CURRENT_TIMESTAMP)
          ), 0)::NUMERIC(12, 2) AS this_month_revenue,
          COALESCE(SUM(price_paid) FILTER (
            WHERE type = 'PURCHASED' 
              AND status = 'COMPLETED' 
              AND created_at >= DATE_TRUNC('month', CURRENT_TIMESTAMP - INTERVAL '1 month')
              AND created_at < DATE_TRUNC('month', CURRENT_TIMESTAMP)
          ), 0)::NUMERIC(12, 2) AS prev_month_revenue,
          COALESCE(SUM(coins) FILTER (
            WHERE type = 'PURCHASED' AND status = 'COMPLETED'
          ), 0)::BIGINT AS total_coins_sold,
          COUNT(*) FILTER (WHERE type = 'PURCHASED')::INT AS total_purchases_attempted,
          COUNT(*) FILTER (WHERE type = 'PURCHASED' AND status = 'COMPLETED')::INT AS total_purchases_completed
        FROM coin_transactions;
      `),

      // 4. Time-series chart
      pool.query(chartQuery),
    ]);

    // Parse Users KPI
    const userRow = usersRes.rows[0] || {};
    const totalUsersCount = userRow.total_count || 0;
    const monthlySignups = userRow.this_month_signups || 0;
    const prevUsersSignups = userRow.prev_month_signups || 0;
    const userMoM = calculateMoM(monthlySignups, prevUsersSignups);

    // Parse Creators KPI
    const creatorRow = creatorsRes.rows[0] || {};
    const totalCreatorsCount = creatorRow.total_verified || 0;
    const pendingVerification = creatorRow.pending_verification || 0;
    const thisMonthCreators = creatorRow.this_month_creators || 0;
    const prevMonthCreators = creatorRow.prev_month_creators || 0;
    const creatorMoM = calculateMoM(thisMonthCreators, prevMonthCreators);

    // Parse Revenue KPI
    const revRow = revenueRes.rows[0] || {};
    const grossInr = parseFloat(revRow.gross_inr || "0");
    const thisMonthRevenue = parseFloat(revRow.this_month_revenue || "0");
    const prevMonthRevenue = parseFloat(revRow.prev_month_revenue || "0");
    const totalCoinsSold = parseInt(revRow.total_coins_sold || "0", 10);
    const attempted = parseInt(revRow.total_purchases_attempted || "0", 10);
    const completed = parseInt(revRow.total_purchases_completed || "0", 10);
    const successRate = attempted > 0 ? `${((completed / attempted) * 100).toFixed(1)}%` : "100.0%";
    const revenueMoM = calculateMoM(thisMonthRevenue, prevMonthRevenue);

    return res.json({
      success: true,
      range,
      kpis: {
        totalUsers: {
          count: totalUsersCount,
          monthlySignups,
          changePercent: userMoM.changePercent,
          isPositive: userMoM.isPositive,
          subtext: "vs. previous month",
          detail: `${monthlySignups.toLocaleString("en-IN")} new signups this month`,
        },
        totalCreators: {
          count: totalCreatorsCount,
          pendingVerification,
          changePercent: creatorMoM.changePercent,
          isPositive: creatorMoM.isPositive,
          subtext: "vs. previous month",
          detail: `${pendingVerification} creators pending verification`,
        },
        totalRevenue: {
          grossInr,
          totalCoinsSold,
          successRate,
          changePercent: revenueMoM.changePercent,
          isPositive: revenueMoM.isPositive,
          subtext: "vs. previous month",
          detail: `${successRate} Google Play billing success`,
        },
      },
      chart: chartRes.rows.map((row) => ({
        label: row.label,
        revenue: parseFloat(row.revenue),
        coins: parseInt(row.coins, 10),
        transactions: row.transactions,
      })),
    });
  } catch (err) {
    console.error("Dashboard overview query failed:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch dashboard overview data",
      error: err.message,
    });
  }
});

module.exports = router;
