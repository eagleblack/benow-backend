-- Migration: Create Competition System tables, constraints, and indexes
-- Requires: pgcrypto (for gen_random_uuid()), existing tables: admins(id INT), users(user_id UUID)

-- 1. Competitions
CREATE TABLE IF NOT EXISTS competitions (
  competition_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(150) NOT NULL,
  category VARCHAR(60) NOT NULL,
  description TEXT,
  background_media_key TEXT,
  background_image_url TEXT NOT NULL,
  winning_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (winning_amount >= 0),
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  start_date TIMESTAMPTZ NOT NULL,
  end_date TIMESTAMPTZ NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'UPCOMING'
    CHECK (status IN ('UPCOMING', 'LIVE', 'TRENDING', 'ENDED', 'CANCELLED')),
  participants_count INT NOT NULL DEFAULT 0 CHECK (participants_count >= 0),
  votes_count INT NOT NULL DEFAULT 0 CHECK (votes_count >= 0),
  created_by INT REFERENCES admins(id) ON DELETE SET NULL,
  finalized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_competitions_date_range CHECK (end_date > start_date)
);

CREATE INDEX IF NOT EXISTS idx_competitions_status_dates
  ON competitions (status, start_date DESC, end_date ASC);

CREATE INDEX IF NOT EXISTS idx_competitions_category_status
  ON competitions (category, status);

CREATE INDEX IF NOT EXISTS idx_competitions_created_at
  ON competitions (created_at DESC);

-- 2. Competition Entries
CREATE TABLE IF NOT EXISTS competition_entries (
  entry_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  competition_id UUID NOT NULL REFERENCES competitions(competition_id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  media_key TEXT NOT NULL,
  media_url TEXT,
  blurhash TEXT,
  caption TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'RESERVED'
    CHECK (status IN ('RESERVED', 'PUBLISHED', 'DISQUALIFIED', 'DELETED')),
  moderation_reason TEXT,
  votes_count INT NOT NULL DEFAULT 0 CHECK (votes_count >= 0),
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce at most 1 non-deleted entry per user per competition
-- (Allows users who deleted an entry to re-enter while blocking duplicate active/published/disqualified entries)
CREATE UNIQUE INDEX IF NOT EXISTS uq_competition_entries_comp_user_active
  ON competition_entries (competition_id, user_id)
  WHERE status IN ('RESERVED', 'PUBLISHED', 'DISQUALIFIED');

-- Fast voting feed and ranking queries
CREATE INDEX IF NOT EXISTS idx_competition_entries_feed_rank
  ON competition_entries (competition_id, status, votes_count DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_competition_entries_user_comp
  ON competition_entries (user_id, competition_id);

-- 3. Competition Votes
CREATE TABLE IF NOT EXISTS competition_votes (
  vote_id BIGSERIAL PRIMARY KEY,
  competition_id UUID NOT NULL REFERENCES competitions(competition_id) ON DELETE CASCADE,
  entry_id UUID NOT NULL REFERENCES competition_entries(entry_id) ON DELETE CASCADE,
  voter_user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_competition_votes_entry_voter UNIQUE (entry_id, voter_user_id)
);

CREATE INDEX IF NOT EXISTS idx_competition_votes_comp_voter
  ON competition_votes (competition_id, voter_user_id);

CREATE INDEX IF NOT EXISTS idx_competition_votes_entry
  ON competition_votes (entry_id);

-- 4. Competition Winners (finalized ranking snapshot & payout tracking)
CREATE TABLE IF NOT EXISTS competition_winners (
  winner_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  competition_id UUID NOT NULL REFERENCES competitions(competition_id) ON DELETE CASCADE,
  entry_id UUID NOT NULL REFERENCES competition_entries(entry_id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE RESTRICT,
  rank INT NOT NULL CHECK (rank >= 1),
  final_votes INT NOT NULL CHECK (final_votes >= 0),
  prize_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (prize_amount >= 0),
  payout_status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
    CHECK (payout_status IN ('PENDING', 'CREDITED', 'FAILED')),
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_competition_winners_comp_entry UNIQUE (competition_id, entry_id),
  CONSTRAINT uq_competition_winners_comp_rank UNIQUE (competition_id, rank)
);

CREATE INDEX IF NOT EXISTS idx_competition_winners_comp_rank
  ON competition_winners (competition_id, rank ASC);

CREATE INDEX IF NOT EXISTS idx_competition_winners_user
  ON competition_winners (user_id);
