const { AccessToken, RoomServiceClient, WebhookReceiver } = require("livekit-server-sdk");

const LIVEKIT_URL = process.env.LIVEKIT_URL;
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;

const getRoomServiceClient = () => {
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    throw new Error("LiveKit environment variables are not properly configured");
  }
  const httpUrl = LIVEKIT_URL.replace(/^ws(s?):\/\//, "http$1://");
  return new RoomServiceClient(httpUrl, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
};

const getWebhookReceiver = () => {
  if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    throw new Error("LiveKit credentials are not configured");
  }
  return new WebhookReceiver(LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
};

/**
 * Creates a LiveKit room with maxParticipants = 2
 */
async function createCallRoom(roomName) {
  const roomService = getRoomServiceClient();
  return await roomService.createRoom({
    name: String(roomName),
    maxParticipants: 2,
    emptyTimeout: 300, // 5 minutes if empty
  });
}

/**
 * Deletes a LiveKit room when a call finishes
 */
async function deleteCallRoom(roomName) {
  try {
    const roomService = getRoomServiceClient();
    await roomService.deleteRoom(String(roomName));
  } catch (err) {
    // Gracefully ignore error if room is already deleted or not found
    console.warn(`[LiveKit] Could not delete room ${roomName}:`, err.message);
  }
}

/**
 * Mint a participant token with 10-minute TTL, restricted to the room
 */
async function generateCallToken(roomName, userId) {
  if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    throw new Error("LiveKit credentials are not configured");
  }

  const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity: String(userId),
    ttl: "10m",
  });

  token.addGrant({
    roomJoin: true,
    room: String(roomName),
    canPublish: true,
    canSubscribe: true,
  });

  return {
    url: LIVEKIT_URL,
    roomName: String(roomName),
    token: await token.toJwt(),
  };
}

/**
 * Backwards compatibility helper
 */
async function createParticipantToken(roomName, userId) {
  return generateCallToken(roomName, userId);
}

/**
 * Verify incoming LiveKit webhook event
 */
async function verifyWebhookEvent(rawBody, authHeader) {
  const receiver = getWebhookReceiver();
  return await receiver.receive(rawBody, authHeader);
}

module.exports = {
  createCallRoom,
  deleteCallRoom,
  generateCallToken,
  createParticipantToken,
  verifyWebhookEvent,
};