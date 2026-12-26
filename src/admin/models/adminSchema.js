// src/admin/models/adminSchema.js
const pool = require("../../config/db");

const CREATE_ADMIN_TABLES_SQL = `
-- 1. Admins Table
CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY,
  admin_id VARCHAR(50) UNIQUE NOT NULL,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(150) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(50) NOT NULL DEFAULT 'superadmin',
  avatar_url TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 2. Admin Refresh Tokens & Sessions Table
CREATE TABLE IF NOT EXISTS admin_refresh_tokens (
  id SERIAL PRIMARY KEY,
  admin_id INT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  token_id VARCHAR(100) UNIQUE NOT NULL,
  token_hash VARCHAR(255) NOT NULL,
  user_agent TEXT,
  ip_address VARCHAR(45),
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  revoked_at TIMESTAMP WITH TIME ZONE,
  replaced_by_token_id VARCHAR(100),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_admin_refresh_tokens_token_id ON admin_refresh_tokens(token_id);
CREATE INDEX IF NOT EXISTS idx_admin_refresh_tokens_admin_id ON admin_refresh_tokens(admin_id);

-- 3. User KYC Table
CREATE TABLE IF NOT EXISTS user_kyc (
  id SERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  account_holder_name VARCHAR(255) NOT NULL,
  account_number VARCHAR(50) NOT NULL,
  ifsc_code VARCHAR(11) NOT NULL,
  pan_card VARCHAR(10) NOT NULL UNIQUE,
  pan_image_url TEXT NOT NULL,
  kyc_status VARCHAR(20) DEFAULT 'PENDING' CHECK (kyc_status IN ('PENDING', 'VERIFIED', 'REJECTED')),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_kyc_user_id ON user_kyc(user_id);
CREATE INDEX IF NOT EXISTS idx_user_kyc_pan ON user_kyc(pan_card);
CREATE INDEX IF NOT EXISTS idx_user_kyc_status ON user_kyc(kyc_status);

-- 4. Products Table (Coin Packs)
CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  product_id VARCHAR(100) UNIQUE NOT NULL,
  title VARCHAR(100) NOT NULL,
  description TEXT,
  coins INT NOT NULL,
  original_price NUMERIC(10, 2) NOT NULL,
  discount_percent NUMERIC(5, 2) DEFAULT 0,
  selling_price NUMERIC(10, 2) NOT NULL,
  currency VARCHAR(10) DEFAULT 'INR',
  tag VARCHAR(50),
  icon_url TEXT,
  is_active BOOLEAN DEFAULT TRUE,
  play_store_status VARCHAR(20) DEFAULT 'pending',
  play_store_error TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE products ADD COLUMN IF NOT EXISTS tag VARCHAR(50);
ALTER TABLE products ADD COLUMN IF NOT EXISTS icon_url TEXT;
CREATE INDEX IF NOT EXISTS idx_products_product_id ON products(product_id);
CREATE INDEX IF NOT EXISTS idx_products_is_active ON products(is_active);

-- 5. Withdrawal Management Table (Platform Payout & Conversion Policies)
CREATE TABLE IF NOT EXISTS withdrawlmanagement (
  id SERIAL PRIMARY KEY,
  creator_revenue_share_percentage NUMERIC(5, 2) NOT NULL DEFAULT 70.00,
  coin_to_inr_rate NUMERIC(10, 4) NOT NULL DEFAULT 0.7000,
  tds_deduction_percentage NUMERIC(5, 2) NOT NULL DEFAULT 10.00,
  tds_threshold_amount NUMERIC(10, 2) NOT NULL DEFAULT 10000.00,
  minimum_withdrawal_coins INT NOT NULL DEFAULT 5000,
  minimum_withdrawal_amount NUMERIC(10, 2) NOT NULL DEFAULT 3500.00,
  payout_terms_note TEXT DEFAULT '70% Creator / 30% Benow',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Seed default policy configuration if empty
INSERT INTO withdrawlmanagement (
  id,
  creator_revenue_share_percentage,
  coin_to_inr_rate,
  tds_deduction_percentage,
  tds_threshold_amount,
  minimum_withdrawal_coins,
  minimum_withdrawal_amount,
  payout_terms_note
) VALUES (
  1, 70.00, 0.7000, 10.00, 10000.00, 5000, 3500.00, '70% Creator / 30% Benow'
) ON CONFLICT (id) DO NOTHING;

-- 6. Sub-Brokers (Coin Resellers / Agents)
CREATE TABLE IF NOT EXISTS sub_brokers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  broker_code VARCHAR(30) UNIQUE NOT NULL,
  name VARCHAR(150) NOT NULL,
  email VARCHAR(255) UNIQUE NOT NULL,
  whatsapp_number VARCHAR(20) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  coins_balance BIGINT NOT NULL DEFAULT 0,
  total_coins_allocated BIGINT NOT NULL DEFAULT 0,
  total_coins_sold BIGINT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sub_brokers_email ON sub_brokers(email);
CREATE INDEX IF NOT EXISTS idx_sub_brokers_whatsapp ON sub_brokers(whatsapp_number);
CREATE INDEX IF NOT EXISTS idx_sub_brokers_code ON sub_brokers(broker_code);

-- 7. Sub-Broker Coin Transactions (Audit & Inventory Ledger)
CREATE TABLE IF NOT EXISTS sub_broker_coin_transactions (
  id BIGSERIAL PRIMARY KEY,
  sub_broker_id UUID NOT NULL REFERENCES sub_brokers(id) ON DELETE CASCADE,
  type VARCHAR(30) NOT NULL,
  coins BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  admin_id INT,
  notes TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sb_tx_broker_id ON sub_broker_coin_transactions(sub_broker_id);
CREATE INDEX IF NOT EXISTS idx_sb_tx_created_at ON sub_broker_coin_transactions(created_at DESC);
`;

const { initCompetitionTables } = require("../../models/competitionSchema");

async function initAdminTables() {
  try {
    await pool.query(CREATE_ADMIN_TABLES_SQL);
    console.log("✅ Admin tables initialized successfully");
    await initCompetitionTables(pool);
  } catch (err) {
    console.error("❌ Failed to initialize admin tables:", err);
  }
}

// Auto-initialize tables
initAdminTables();

module.exports = {
  initAdminTables,
};
