const express = require("express");
const pool = require("../config/db");
const livekitService = require("../services/livekitService");
const callEvents = require("../services/callEventsService");

const router = express.Router();

router.post("/webhook", async (req, res) => {
  const authHeader = req.headers["authorization"];
  const rawBody = req.rawBody || (typeof req.body === "string" ? req.body : JSON.stringify(req.body));

  let event;
  try {
    event = await livekitService.verifyWebhookEvent(rawBody, authHeader);
  } catch (err) {
    console.error("[LiveKit Webhook] Signature verification failed:", err.message);
    return res.status(401).send("Unauthorized: Invalid signature");
  }

  const eventName = event.event;
  const roomName = event.room?.name;

  if (!roomName) {
    return res.status(200).send("Ignored: No room specified");
  }

  try {
    switch (eventName) {
      case "participant_joined": {
        // If both participants joined (or room has 2 participants), transition to connected
        const numParticipants = event.room?.numParticipants || 0;
        if (numParticipants >= 2) {
          const updateRes = await pool.query(
            `UPDATE calls
             SET status = 'connected',
                 connected_at = COALESCE(connected_at, now()),
                 grace_expires_at = NULL,
                 version = version + 1
             WHERE livekit_room = $1 AND status = 'accepted'
             RETURNING *;`,
            [roomName]
          );
          if (updateRes.rows.length > 0) {
            console.log(`[LiveKit Webhook] Call ${roomName} transitioned to connected`);
          }
        }

        // If participant rejoined during a grace period while connected, clear grace_expires_at
        await pool.query(
          `UPDATE calls
           SET grace_expires_at = NULL,
               version = version + 1
           WHERE livekit_room = $1 AND status = 'connected' AND grace_expires_at IS NOT NULL;`,
          [roomName]
        );
        break;
      }

      case "participant_left": {
        // If participant left while call is connected, begin 30-second grace countdown
        const resGrace = await pool.query(
          `UPDATE calls
           SET grace_expires_at = now() + interval '30 seconds',
               version = version + 1
           WHERE livekit_room = $1 AND status = 'connected' AND grace_expires_at IS NULL
           RETURNING *;`,
          [roomName]
        );
        if (resGrace.rows.length > 0) {
          console.log(`[LiveKit Webhook] Call ${roomName} participant left. 30s grace period set.`);
        }
        break;
      }

      case "room_finished": {
        // Room ended; finalize any call row that is still non-final
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const finalizeRes = await client.query(
            `UPDATE calls
             SET status = 'ended',
                 ended_at = now(),
                 end_reason = COALESCE(end_reason, 'room_finished'),
                 version = version + 1
             WHERE livekit_room = $1 AND status NOT IN ('ended','canceled','declined','missed','busy','failed')
             RETURNING *;`,
            [roomName]
          );

          if (finalizeRes.rows.length > 0) {
            const endedCall = finalizeRes.rows[0];
            await client.query("DELETE FROM active_calls WHERE call_id = $1;", [endedCall.id]);
            await client.query("COMMIT");

            // Notify participants over websocket
            callEvents.emitCallEnded({
              recipientId: endedCall.caller_id,
              callId: endedCall.id,
              endReason: endedCall.end_reason,
              endedAt: endedCall.ended_at,
            });
            callEvents.emitCallEnded({
              recipientId: endedCall.callee_id,
              callId: endedCall.id,
              endReason: endedCall.end_reason,
              endedAt: endedCall.ended_at,
            });
          } else {
            await client.query("COMMIT");
          }
        } catch (dbErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw dbErr;
        } finally {
          client.release();
        }
        break;
      }

      default:
        // Ignore other events safely
        break;
    }

    return res.status(200).send("OK");
  } catch (err) {
    console.error(`[LiveKit Webhook] Error processing event ${eventName}:`, err);
    return res.status(500).send("Internal Server Error");
  }
});

module.exports = router;
