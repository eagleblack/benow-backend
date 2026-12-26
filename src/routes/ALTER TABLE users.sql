ALTER TABLE users
ADD COLUMN gender has_added_verification_request
ADD COLUMN gender VARCHAR(20),
ADD COLUMN has_added_verification_request BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN has_skipped_verification BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE users
ADD COLUMN has_added_verification_request BOOLEAN NOT NULL DEFAULT false,

CREATE TABLE verification_requests (
    id BIGSERIAL PRIMARY KEY,

    user_id UUID NOT NULL,

    audio_url TEXT,

    status VARCHAR(30) NOT NULL DEFAULT 'PENDING',

    rejection_reason TEXT,

    verified_at TIMESTAMP WITH TIME ZONE,

    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

ALTER TABLE conversations
ADD COLUMN description TEXT,
ADD COLUMN is_approval_required BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN max_members INT DEFAULT 200;

  

ALTER TABLE conversation_participants
ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'approved' -- 'approved', 'pending', 'rejected', 'banned'

CREATE INDEX idx_group_participants_status 
ON conversation_participants (conversation_id, status);

CREATE TABLE group_join_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    UNIQUE (conversation_id, user_id)
);

CREATE TABLE calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  caller_id        uuid NOT NULL REFERENCES users(user_id),
  callee_id        uuid NOT NULL REFERENCES users(user_id),
  type             text NOT NULL CHECK (type IN ('audio', 'video')),
  status           text NOT NULL DEFAULT 'initiated' CHECK (status IN
                     ('initiated','ringing','accepted','connected',
                      'ended','canceled','declined','missed','busy','failed')),
  end_reason       text,
  livekit_room     text NOT NULL,
  idempotency_key  text,
  version          int NOT NULL DEFAULT 0,

  created_at       timestamptz NOT NULL DEFAULT now(),
  ringing_at       timestamptz,
  answered_at      timestamptz,
  connected_at     timestamptz,
  ended_at         timestamptz,

  ring_expires_at  timestamptz,
  grace_expires_at timestamptz,
  max_ends_at      timestamptz,

  CHECK (caller_id <> callee_id),
  UNIQUE (caller_id, idempotency_key)
);

CREATE INDEX calls_caller_history ON calls (caller_id, created_at DESC);
CREATE INDEX calls_callee_history ON calls (callee_id, created_at DESC);

CREATE INDEX calls_in_progress ON calls (ring_expires_at, grace_expires_at, max_ends_at)
  WHERE status IN ('initiated', 'ringing', 'accepted', 'connected');

CREATE TABLE active_calls (
  user_id uuid PRIMARY KEY REFERENCES users(user_id),
  call_id uuid NOT NULL REFERENCES calls(id)
);

CREATE TABLE coin_transactions (
    id SERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    type VARCHAR(20) NOT NULL CHECK (type IN ('PURCHASED', 'APP_BONUS', 'REDEEMED')),
    coins INT NOT NULL,                            -- e.g. +100 for purchase/bonus, -50 for redeem
    balance_after INT NOT NULL,                    -- user total_coins after transaction
    description VARCHAR(255),
    
    -- IAP Verification Fields
    payment_provider VARCHAR(20),                  -- 'GOOGLE_PLAY'
    product_id VARCHAR(100),                       -- 'coins_pack_100'
    purchase_token TEXT UNIQUE,                    -- UNIQUE constraint prevents duplicate processing
    order_id VARCHAR(100),                         -- 'GPA.XXXX-XXXX-XXXX-XXXXX'
    currency VARCHAR(10),                          -- 'INR' / 'USD'
    price_paid DECIMAL(10, 2),                     -- 99.00

    status VARCHAR(20) NOT NULL DEFAULT 'COMPLETED',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Index for fast user transaction history lookups
CREATE INDEX idx_coin_transactions_user_id ON coin_transactions(user_id);

-- Optional: Index on purchase_token for quick duplicate checks during verification webhooks/API calls
CREATE INDEX idx_coin_transactions_purchase_token ON coin_transactions(purchase_token);


ALTER TABLE refresh_tokens
  ADD COLUMN rotated_at TIMESTAMPTZ NULL,
  ADD COLUMN replaced_by_token TEXT NULL;


  -- 1. Add total_views counter to posts table (if not already present)
ALTER TABLE posts 
ADD COLUMN IF NOT EXISTS total_views INT NOT NULL DEFAULT 0;
-- 2. Create the post_views tracking table
CREATE TABLE IF NOT EXISTS post_views (
    id BIGSERIAL PRIMARY KEY,
    post_id UUID NOT NULL REFERENCES posts(post_id) ON DELETE CASCADE,
    viewer_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Ensures a user is only recorded once per post (unique view)
    CONSTRAINT unique_post_viewer UNIQUE (post_id, viewer_id)
);
-- Index for fetching the viewer list ordered by recent views (for post author)
CREATE INDEX IF NOT EXISTS idx_post_views_post_recent 
ON post_views (post_id, viewed_at DESC);
-- Index for fast lookup when checking if a user has already seen a post
CREATE INDEX IF NOT EXISTS idx_post_views_viewer_lookup 
ON post_views (viewer_id, post_id);

ssh -i benow-server-t3-small.pem ubuntu@107.21.193.115


ALTER TABLE users ADD COLUMN is_banned BOOLEAN DEFAULT true;

-- Products / Coin Packs Table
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
  is_active BOOLEAN DEFAULT TRUE,
  play_store_status VARCHAR(20) DEFAULT 'pending',
  play_store_error TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Add tag and icon_url columns to products table if products table already exists
ALTER TABLE products ADD COLUMN IF NOT EXISTS tag VARCHAR(50);
ALTER TABLE products ADD COLUMN IF NOT EXISTS icon_url TEXT;
CREATE INDEX IF NOT EXISTS idx_products_product_id ON products(product_id);
CREATE INDEX IF NOT EXISTS idx_products_is_active ON products(is_active);

-- Withdrawal Management Policy Table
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

ALTER TABLE users 
ADD COLUMN is_banned BOOLEAN DEFAULT false,
ADD COLUMN banned_reason TEXT;
0|benow-ap | Refresh token request received
0|benow-ap | [REFRESH] 403: old token used after grace window. token end: aVjinHNs
0|benow-ap | Logout request received: {
0|benow-ap |   tokenEnd: 'aVjinHNs',
0|benow-ap |   deviceId: '2b17aaee-256d-43f0-8fd3-d10e7e3c0229'
0|benow-ap | }

CREATE TABLE IF NOT EXISTS withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  display_id VARCHAR(50) UNIQUE,                  -- Optional friendly code e.g. 'WTH-9021'
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  
  -- Coin & Valuation Snapshot
  requested_coins BIGINT NOT NULL,                -- e.g. 25000
  coin_to_inr_rate NUMERIC(10, 4) NOT NULL,       -- Locked-in rate at request time (e.g. 0.7000)
  gross_amount_inr NUMERIC(10, 2) NOT NULL,       -- e.g. 17500.00
  tds_percentage NUMERIC(5, 2) NOT NULL DEFAULT 10.00,
  tds_amount_inr NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
  net_payable_inr NUMERIC(10, 2) NOT NULL,        -- gross_amount_inr - tds_amount_inr
  
  -- Lifecycle Status: 'pending', 'approved', 'processing', 'completed', 'rejected'
  status VARCHAR(20) NOT NULL DEFAULT 'pending',

  -- Bank & KYC Snapshot frozen at moment of request
  account_holder_name VARCHAR(150),
  account_number VARCHAR(50),
  ifsc_code VARCHAR(20),
  bank_name VARCHAR(100),
  pan_card VARCHAR(20),

  -- Payout Clearance Details
  payout_reference_utr VARCHAR(100),              -- Bank UTR / IMPS reference
  payment_mode VARCHAR(50) DEFAULT 'IMPS',        -- 'IMPS', 'NEFT', 'UPI'
  rejection_reason TEXT,
  processed_by INT,                               -- Admin user ID who reviewed/approved
  
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  processed_at TIMESTAMP WITH TIME ZONE
);

-- Essential Performance Indexes
CREATE INDEX IF NOT EXISTS idx_withdrawals_user_id ON withdrawals(user_id);
CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status);
CREATE INDEX IF NOT EXISTS idx_withdrawals_created_at ON withdrawals(created_at DESC);

ALTER TABLE users 
ADD COLUMN IF NOT EXISTS total_earned_coins BIGINT NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS locked_withdrawal_coins BIGINT NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS total_redeemed_coins BIGINT NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS redeemable_coins BIGINT NOT NULL DEFAULT 0;
 
-- Creator Earnings Index for leaderboard & queries
CREATE INDEX IF NOT EXISTS idx_users_total_earned_coins ON users(total_earned_coins DESC);
  
  CREATE TABLE public.post_views (
    id BIGINT NOT NULL GENERATED BY DEFAULT AS IDENTITY,
    post_id UUID NOT NULL,
    viewer_id UUID NOT NULL,
    viewed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),

    CONSTRAINT post_views_pkey PRIMARY KEY (id),

    CONSTRAINT unique_post_viewer UNIQUE (post_id, viewer_id),

    CONSTRAINT post_views_post_id_fkey
        FOREIGN KEY (post_id)
        REFERENCES public.posts(post_id)
        ON DELETE CASCADE,

    CONSTRAINT post_views_viewer_id_fkey
        FOREIGN KEY (viewer_id)
        REFERENCES public.users(user_id)
        ON DELETE CASCADE
);

CREATE INDEX idx_post_views_post_recent
    ON public.post_views (post_id, viewed_at DESC);

CREATE INDEX idx_post_views_viewer_lookup
    ON public.post_views (viewer_id, post_id);

-- 1. Add reaction_type column (existing rows automatically become 'like')
ALTER TABLE post_likes 
ADD COLUMN reaction_type VARCHAR(32) NOT NULL DEFAULT 'love';
-- 2. Index for quick lookups and aggregations per reaction
CREATE INDEX idx_post_likes_post_reaction ON post_likes(post_id, reaction_type);