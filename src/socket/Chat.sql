CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Conversations Table
CREATE TABLE conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type TEXT NOT NULL CHECK (type IN ('direct', 'group')),
  dm_key TEXT UNIQUE,                                -- Deduplication key (min_uid:max_uid)
  name TEXT,                                        -- NULL for direct chats
  avatar_url TEXT,                                  -- NULL for direct chats
  created_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
  last_seq BIGINT NOT NULL DEFAULT 0,               -- Atomic counter for sequential ordering
  last_message_id UUID,                             -- Linked after messages table via ALTER TABLE
  last_message_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- 2. Participants & Per-User Preferences
CREATE TABLE conversation_participants (
  conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
  role TEXT DEFAULT 'member' CHECK (role IN ('member', 'admin', 'owner')),
  joined_at TIMESTAMPTZ DEFAULT now(),
  last_read_seq BIGINT NOT NULL DEFAULT 0,          -- Instant unread badge: (last_seq - last_read_seq)
  last_read_at TIMESTAMPTZ,
  muted_until TIMESTAMPTZ,
  is_archived BOOLEAN DEFAULT false,
  is_pinned BOOLEAN DEFAULT false,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE INDEX idx_participants_user ON conversation_participants(user_id);

-- 3. Messages Table
CREATE TABLE messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_uid UUID REFERENCES users(user_id) ON DELETE SET NULL,
  client_id TEXT NOT NULL,                          -- Idempotency key from client
  type TEXT NOT NULL CHECK (type IN ('text', 'image', 'audio', 'video', 'file', 'system')),
  body TEXT,
  reply_to_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  seq BIGINT NOT NULL,  
  status TEXT NOT NULL,                         
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),     -- Essential for delta-sync
  edited_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ
);

-- Foreign Key for conversations.last_message_id
ALTER TABLE conversations 
ADD CONSTRAINT fk_last_message 
FOREIGN KEY (last_message_id) REFERENCES messages(id) ON DELETE SET NULL;

-- Core Message Indexes
CREATE UNIQUE INDEX idx_messages_conv_seq ON messages(conversation_id, seq);
CREATE UNIQUE INDEX idx_messages_client_id ON messages(conversation_id, sender_uid, client_id);
CREATE INDEX idx_messages_conv_created ON messages(conversation_id, created_at DESC);
CREATE INDEX idx_messages_sync ON messages(conversation_id, updated_at ASC);

-- 4. Message Attachments
CREATE TABLE message_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  kind TEXT CHECK (kind IN ('image', 'audio', 'video', 'file')),
  storage_key TEXT NOT NULL,                        -- S3 object key
  thumbnail_key TEXT,
  mime_type TEXT,
  size_bytes BIGINT,
  duration_ms INT,
  width INT, 
  height INT,
  waveform JSONB,
  status TEXT DEFAULT 'uploaded' CHECK (status IN ('pending', 'uploaded', 'failed')),
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 5. User Devices (Push Tokens)
CREATE TABLE devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  push_token TEXT NOT NULL UNIQUE,
  platform TEXT CHECK (platform IN ('ios', 'android')),
  app_version TEXT,
  last_seen_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX idx_devices_user ON devices(user_id);

-- 6. Auto-update Trigger for updated_at
CREATE OR REPLACE FUNCTION update_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_messages_updated_at
BEFORE UPDATE ON messages
FOR EACH ROW EXECUTE FUNCTION update_timestamp();

CREATE TRIGGER trg_conversations_updated_at
BEFORE UPDATE ON conversations
FOR EACH ROW EXECUTE FUNCTION update_timestamp();


CREATE INDEX idx_conversations_updated ON conversations (updated_at DESC);

---CONTRACT DATA LAYER---

{
  success: true,
  conversations: [
    {
      id: "conv-789",
      type: "direct",
      name,
      avatar_url,
      other_user: {
        id: "user-456",
        username: "Sarah John",
        profilePicture: "https://..."
      },

      lastMessage: {
        id: "msg-456",
        client_id:'msg-xyz0',
        senderId: "user-123",
        type: "text",
        body: "Hey, how are you?",
        seq: 42,
        createdAt: "2026-08-28T12:30:00Z"
      },

      last_message_at: "2026-08-28T12:30:00Z",

      unreadCount: 3,
       last_message_id:,
      last_read_seq: 39,
      last_seq: 42,
      updated_at: "2026-08-28T12:30:00Z"
    }
  ],

}


CREATE TABLE post_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    post_id UUID NOT NULL,
    user_id UUID NOT NULL,

    parent_comment_id UUID NULL,

    content TEXT NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL,

    CONSTRAINT post_comments_post_fk
        FOREIGN KEY (post_id)
        REFERENCES posts(post_id)
        ON DELETE CASCADE,

    CONSTRAINT post_comments_user_fk
        FOREIGN KEY (user_id)
        REFERENCES users(user_id)
        ON DELETE CASCADE,

    CONSTRAINT post_comments_parent_fk
        FOREIGN KEY (parent_comment_id)
        REFERENCES post_comments(id)
        ON DELETE CASCADE,

    CONSTRAINT post_comments_content_check
        CHECK (length(trim(content)) > 0)
);


-- Comments for a post, newest first
CREATE INDEX idx_post_comments_post_created
ON post_comments (post_id, created_at DESC, id DESC);


-- User's comments
CREATE INDEX idx_post_comments_user
ON post_comments (user_id);


-- Replies to a comment
CREATE INDEX idx_post_comments_parent
ON post_comments (parent_comment_id);


-- Active comments only
CREATE INDEX idx_post_comments_active
ON post_comments (post_id, created_at DESC, id DESC)
WHERE deleted_at IS NULL;


-- Create the user_kyc table without regex constraints
-- Create the user_kyc table with UUID user reference
CREATE TABLE user_kyc (
    id SERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    account_holder_name VARCHAR(255) NOT NULL,
    account_number VARCHAR(50) NOT NULL, -- Note: Store encrypted or masked in production
    ifsc_code VARCHAR(11) NOT NULL,
    pan_card VARCHAR(10) NOT NULL UNIQUE,
    pan_image_url TEXT NOT NULL, -- Stores the secure URL or file path of the uploaded PAN image
    kyc_status VARCHAR(20) DEFAULT 'PENDING' CHECK (kyc_status IN ('PENDING', 'VERIFIED', 'REJECTED')),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Add performance indexes
CREATE INDEX idx_user_kyc_user_id ON user_kyc(user_id);
CREATE INDEX idx_user_kyc_pan ON user_kyc(pan_card);
CREATE INDEX idx_user_kyc_status ON user_kyc(kyc_status);


ALTER TABLE users 
ADD COLUMN is_kyc_added BOOLEAN NOT NULL DEFAULT FALSE;