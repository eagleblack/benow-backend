# 1:1 Audio/Video Calling (Phase 1)

This project includes a server-authoritative 1:1 audio and video calling engine powered by PostgreSQL state machine, LiveKit SFU media rooms, and the existing Socket.IO chat websocket.

---

## 1. REST Endpoints

All endpoints require authentication (`Authorization: Bearer <token>`). The user ID is extracted directly from the verified auth token (`req.user.userId`).

| Method | Endpoint | Description | Headers / Body |
|---|---|---|---|
| `POST` | `/calls` | Initiate a new 1:1 call | Header: `Idempotency-Key` (required)<br/>Body: `{ "calleeId": "<uuid>", "type": "audio"\|"video" }` |
| `POST` | `/calls/:id/ringing` | Callee confirms incoming screen is showing | None |
| `POST` | `/calls/:id/accept` | Callee accepts incoming call and receives token | None |
| `POST` | `/calls/:id/decline` | Callee declines incoming call | None |
| `POST` | `/calls/:id/cancel` | Caller cancels call before answer | None |
| `POST` | `/calls/:id/end` | Participant ends call after answer | None |
| `POST` | `/calls/:id/token` | Re-issue 10-minute LiveKit token for active call | None |
| `GET` | `/calls/active` | Retrieve user's current non-final call, if any | None |
| `GET` | `/calls/history` | Paginated call history enriched with `direction` (incoming/outgoing), `duration_seconds`, and `other_user` | Query: `?limit=20&cursor=<base64>` OR `?limit=20&page=1` |
| `POST` | `/livekit/webhook` | LiveKit server webhook signature verification | Verified by `WebhookReceiver` |

---

## 2. WebSocket Events (`/chat` Namespace)

Dispatched to individual users through the room `user:<userId>` on the `/chat` namespace:

- `call.incoming` (to Callee): `{ callId, caller: { userId, username, name, profileImage }, type, expiresAt }`
- `call.ringing` (to Caller): `{ callId, ringingAt }`
- `call.accepted` (to Caller): `{ callId, answeredAt }`
- `call.declined` (to Caller): `{ callId, endedAt }`
- `call.canceled` (to Callee): `{ callId, endedAt }`
- `call.ended` (to Participant): `{ callId, endReason, endedAt }`
- `call.missed` (to Callee): `{ callId, endedAt }`
- `call.busy` (to Caller): `{ calleeId, timestamp }`

---

## 3. High-Priority FCM Push Notifications (Data-Only)

Sent to registered devices in the `devices` table for full-screen incoming calls and cancellation:

1. **`CALL_INCOMING`**: Sent to callee upon `POST /calls`.
   - Data payload: `{ type: "CALL_INCOMING", callId, callerId, callerName, callerAvatar, callType, expiresAt }`
   - Android options: `{ priority: "high", ttl: 40 }`
2. **`CALL_CANCELED`**: Sent to dismiss incoming screen / cancel ringing.
   - Data payload: `{ type: "CALL_CANCELED", callId, reason }`
   - Reasons:
     - `caller_hung_up`: Caller canceled before answer.
     - `ring_timeout`: 40-second sweeper expired (phone posts missed call banner).
     - `answered_elsewhere`: Callee answered on another device.
     - `declined`: Callee declined call.

---

## 4. Environment Variables

Configure these in `.env`:

```env
# LiveKit Cloud or Self-Hosted
LIVEKIT_URL=wss://your-livekit-instance.livekit.cloud
LIVEKIT_API_KEY=your_api_key
LIVEKIT_API_SECRET=your_api_secret

# Database
DB_HOST=localhost
DB_PORT=5432
DB_USER=benowuser
DB_PASSWORD=your_password
DB_NAME=benow
DATABASE_URL=postgresql://benowuser:your_password@localhost:5432/benow

# Socket / Redis Adapter
REDIS_URL=redis://127.0.0.1:6379
ACCESS_TOKEN_SECRET=your_jwt_secret
```

---

## 4. Running Tests

The test suite uses Node.js's native test runner (`node:test` + `node:assert`):

```bash
node --test tests/callsService.test.js
```

### Covered Test Cases:
1. **Privacy & Block security in both directions**:
   - Caller blocked callee $\rightarrow$ `403 CALLER_BLOCKED_CALLEE` (0 rows created).
   - Callee blocked caller $\rightarrow$ `403 CALL_UNAVAILABLE` (0 rows created, privacy preserved).
   - Non-existent callee $\rightarrow$ `403 CALL_UNAVAILABLE` (0 rows created).
2. **Call creation & tokens**:
   - Atomic creation in PostgreSQL with 2 `active_calls` rows.
   - 10-minute LiveKit token generated for caller.
3. **Idempotency**:
   - Retries with identical `Idempotency-Key` return existing call without duplicate room creation.
4. **Busy detection**:
   - Primary key collision on `active_calls` triggers atomic transaction rollback and returns `486 BUSY`.
5. **Accept vs. Cancel race condition**:
   - Atomic CAS (`compare-and-set`) update guarantees only one transaction wins, and the other receives `409 Conflict`.
6. **Active calls cleanup**:
   - Final status transitions (`declined`, `canceled`, `ended`) atomically purge `active_calls`.
7. **Background Sweeper**:
   - Expiration of `ring_expires_at` transitions calls to `missed` with `end_reason = 'ring_timeout'` and purges `active_calls`.
   - Expiration of `grace_expires_at` transitions calls to `failed` with `end_reason = 'network'`.
8. **Active call status query**:
   - `GET /calls/active` returns active call in progress, and null once finalized.
