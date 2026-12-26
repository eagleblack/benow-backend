# Radar Feature — Architecture Review & Recommendation

## 0. Verdict up front (Q16)

**Keep your Redis ZSET + monotonic sequence + cursor design.** It is fundamentally correct for this problem, and it's the right instinct — most naive presence systems use timestamps or "current rank," both of which break under churn. Sequence numbers don't.

What's actually broken is not the storage layer — it's:

1. Your client-side refill trigger (`users.length < totalOnline`) — conceptually wrong, not just buggy.
2. The implicit assumption that `hasMore=false` is a permanent fact about the dataset.
3. Option B (pushing full profiles through sockets to every viewer) — correct at small scale, **does not survive** 50k viewers.

Everything below assumes: **keep the ZSET, fix the client trigger logic, and use sockets as a thin "something changed" signal — not as a data-delivery channel.**

---

## 1. Recommended architecture: Option C (a specific hybrid, not a vague "mix")

**Principle: Redis + REST cursor pagination is the single source of truth for user data. Socket.IO is a signal, never a data pipe.**

- REST (`GET /radar/online`) is the *only* way user profile data enters the client. This eliminates the dedup/race problems Option B creates by having two write-paths into the same client Map.
- Socket.IO emits a tiny, **batched**, room-scoped event: `{ totalOnline, latestSequence }`. Nothing else. No per-user payload, ever, on the hot path.
- The client's only job on receiving that signal is: *"has my local buffer dropped below threshold, or did latestSequence move past my cursor while my buffer is low? If so, pull."*
- Cursor is **always** `latestSequence` from the server, not "the sequence of the last row I happened to get back." This matters — see §9.

This gives you:
- O(1) socket payload size regardless of how many users are online.
- REST call volume bounded by *viewer buffer depletion rate*, not by *global online-event rate*. A viewer sitting idle staring at 25 buffered users generates zero REST calls no matter how many other people log on/off.
- No dual-source-of-truth race conditions.

---

## 2. Diagram

```
┌─────────────┐      REST: GET /radar/online?cursor=&limit=100
│   RN Client │ ───────────────────────────────────────────► ┌────────────┐
│             │ ◄─────────────────────────────────────────── │  Node.js   │
│  Map<id,u>  │   { users[], nextSequence, totalOnline }      │  REST API │
│  cursor     │                                                └─────┬──────┘
│  totalOnline│                                                      │
│             │      Socket.IO room "radar"                         │ ZADD/ZREM/ZCARD
│             │ ◄─────────────────────────────────────────── ┌──────▼──────┐
└─────────────┘   "radar:update" { totalOnline, latestSeq }   │    Redis    │
      ▲                (batched, e.g. every 500ms–1s)         │  ZSET +     │
      │                                                       │  INCR ctr  │
      │            emitted by                                └──────▲──────┘
      │      ┌─────────────────┐                                    │
      └──────┤  Socket.IO      │◄───────────────────────────────────┘
             │  gateway (batches│   presence change events
             │  + debounces)   │   (user connect/disconnect)
             └─────────────────┘
```

If you run multiple Node instances, put the `@socket.io/redis-adapter` in front — you already run Redis, so this is a config line, not new infrastructure. **You do not need Kafka, NATS, or Redis Streams for this** (Q16 in your list). Presence is inherently lossy/ephemeral — if a notification is dropped, the next REST pull (triggered by the next notification, or reconnect) self-heals via the cursor. You don't need durable replay for a signal whose only job is "go check REST." Reach for Streams only if you later need other services to consume a durable feed of presence events for reasons unrelated to this UI (analytics, audit).

---

## 3. Redis data structures (unchanged from yours, one addition)

```
online:users            ZSET   member=userId, score=sequence
online:user:sequence     INT   INCR counter, never reused, never decremented
user:profile:<userId>    HASH  cached profile (username, avatar, etc.) — TTL or write-through
```

Keep `ZADD` on connect, `ZREM` on disconnect, exactly as you have it.

For `totalOnline`, just use `ZCARD online:users` — don't maintain a separate counter for it. A ZSET cardinality read is O(1) internally (Redis tracks it), so there's no reason to keep two numbers that can drift out of sync. Use `INCR online:user:sequence` *only* for the sequence, not for the count.

---

## 4. API response structure

```json
GET /radar/online?cursor=100&limit=100

{
  "users": [ { "userId": "...", "username": "...", "avatarUrl": "...", "sequence": 101 }, ... ],
  "nextCursor": 130,
  "totalOnline": 80,
  "latestSequence": 130
}
```

Drop `hasMore` as a boolean the client should ever treat as "final." Keep it if you want it for UI (e.g. "you've seen everyone currently online"), but document it internally as **advisory, valid only for this instant** — never a signal to stop listening for future updates. The real "should I fetch again" decision is driven by local buffer depth + `radar:update` events, not by `hasMore`.

`nextCursor` should be `latestSequence`, i.e. the server's global counter value **at query time**, not "the max sequence among rows actually returned." This is the fix that makes edge cases like "the last 3 users in this page went offline microseconds before I queried them" harmless — see §9.

---

## 5. Socket.IO event structure

One event type, room-scoped, debounced/batched server-side:

```json
"radar:update"
{
  "totalOnline": 82,
  "latestSequence": 133
}
```

That's it. No `userId`, no profile, no per-event payload. The client compares `latestSequence` to its own cursor and `totalOnline`/local-buffer-depth to decide whether to pull. Batch these server-side — e.g. coalesce all presence changes in a 500ms–1s window into a single emitted update per room, rather than emitting once per connect/disconnect. At 50k online-events/sec that's the difference between 50k emits/sec/viewer and ~1-2 emits/sec/viewer.

Use a dedicated Socket.IO room (`radar`) for viewers (Q15: yes). Only clients with the Radar screen open should join it — don't broadcast to your whole global connection pool.

---

## 6. Client state (Q20)

```ts
{
  buffer: Map<userId, UserProfile>,   // known, currently-displayable users
  cursor: number,                     // = latestSequence last confirmed from server
  totalOnline: number,
  isFetching: boolean,                // guards against overlapping REST calls
  lowWatermark: 25,                   // trigger refill below this
  pageSize: 100
}
```

No separate "queue" needed — the Map *is* the buffer; the UI consumes/removes from it directly. Keep `isFetching` — this is your main defense against a race between two triggers (a socket event and a buffer-depletion check) firing a fetch at the same moment.

---

## 7. Lifecycles

**Initial connection**
1. Client connects socket, joins `radar` room.
2. Client calls `GET /radar/online?cursor=0&limit=100`.
3. Server returns page 1, `latestSequence`. Client sets `cursor = latestSequence`, populates buffer.

**Cold start (you're the only user online)**
1. `totalOnline=1`, fetch returns `[me]`, `cursor=1`.
2. User #2 comes online → sequence=2 → server batches and emits `radar:update {totalOnline:2, latestSequence:2}`.
3. Client sees `latestSequence(2) > cursor(1)` **and** buffer is below watermark → fetch `cursor=1` → gets sequence 2. Works regardless of whatever `hasMore` said earlier, because refill is cursor-driven, not `hasMore`-driven.

**User joins / leaves**
- Server does `ZADD`/`ZREM`, updates the batched counters, and lets the debounce window flush a single `radar:update`.
- Client never learns about individual joins/leaves directly — it learns "the world moved," and pulls if it needs to.

**Buffer low**
- Any time `buffer.size < lowWatermark` (checked on: UI consuming a user, or a `radar:update` arriving) **and** `!isFetching` **and** `cursor < latestSequence` (or unconditionally if you want to also pick up profile changes) → fetch next page.

**Pagination**
- `GET /radar/online?cursor=<current cursor>&limit=100`, merge results into `buffer` (Map assignment is naturally idempotent — re-adding an existing key is a no-op-ish overwrite), set `cursor = response.latestSequence` (not "last row's sequence" — see §9).

**Reconnect**
- On socket `connect` (including reconnect after drop), **do not trust anything about the gap** — immediately issue one REST fetch from the current cursor to catch up, then resume normal operation. Don't try to diff what you "missed" from socket history; there is none, by design — REST + cursor is your resync mechanism, always.

---

## 8. The 100 → 50 offline → 30 new example, resolved

Your naive check:
```js
if (users.length < totalOnline) fetchMore(); // WRONG
```
is wrong because `users.length` (buffer size) and `totalOnline` (global live count) are answering two unrelated questions. After 50 go offline and 30 new arrive: `totalOnline=80`, and your buffer still has 100 stale entries (50 of which are now offline) unless you're removing them — so `100 < 80` is false, and you never fetch, **and you're also displaying offline users**, which is a second bug hiding in the same line.

Correct approach:
- Buffer size is not "how many rows I fetched" — it's "how many currently-valid users I have," so offline users must be pruned from the buffer proactively. Simplest way: don't try to prune individually via per-user socket events (that reintroduces the fan-out problem) — instead, treat any user your UI is about to display as "trust but don't re-verify constantly"; radar is inherently a soft-realtime feed, brief staleness (showing someone who went offline 1s ago) is an acceptable UX trade, not a correctness bug, the way it would be for say inventory count.
- The refill decision uses `buffer.size < lowWatermark`, entirely independent of `totalOnline`.
- Fetching more always uses `cursor` (sequence-based), so `GET ?cursor=100` correctly returns sequences 101–130 — the 30 new users — regardless of who went offline in between. The 50 offline users simply don't appear in the ZRANGEBYSCORE result; nothing extra to handle.

So: the sequence-cursor mechanism already handles this case correctly. **The only actual bug is the trigger condition**, not the data model.

---

## 9. Why `nextCursor`/`latestSequence` must be the server's global counter, not "last row returned"

Edge case: you request `cursor=0, limit=100`, and by the time Redis executes the range query, the last 3 of the "first 100" users (sequences 98, 99, 100) have already gone offline. `ZRANGEBYSCORE` returns 97 rows (sequences 1–97, plus whatever else is still online up to your limit). If you set `nextCursor` to "the max sequence among returned rows" you might set it to 97 — technically still correct (nothing is lost, since ZRANGEBYSCORE filters by actual ZSET membership, not by count), but it undersells how far you've actually scanned and can produce slightly inefficient (not incorrect) re-scans. Returning the server's live `INCR` counter value as `latestSequence` instead gives the client a precise, unambiguous "I am caught up to exactly this point" marker, which also directly matches what `radar:update` events report — so client-side comparison (`latestSequence > cursor?`) is a single consistent check everywhere, instead of two subtly different notions of "sequence" in different code paths.

---

## 10. Race conditions

| Scenario | Resolution |
|---|---|
| User online then immediately offline before any client fetches them | `ZADD` then `ZREM` — never appears in any `ZRANGEBYSCORE` result. No ghost entry, nothing to clean up. |
| Socket events out of order | Doesn't matter — client only reacts to "did `latestSequence` increase," which is monotonic by construction. |
| Duplicate socket event | Idempotent — re-checking `latestSequence > cursor` on a duplicate is a no-op. |
| Socket connection drops | Client does a catch-up REST fetch on reconnect; no reliance on socket history. |
| REST response and socket event overlap | Both only ever *trigger* a decision (fetch or not); actual data always comes from REST, and `cursor` is only advanced by a REST response, so there's no two-writer conflict. |
| User comes online while a REST request is in flight | Fine — that user's sequence will simply be picked up by the *next* fetch, since either it's already `≤` the in-flight request's range (included) or `>` it (will be caught by the next `radar:update` trigger once `isFetching` clears). |
| Two triggers (buffer-low check + socket event) fire close together | `isFetching` flag prevents overlapping REST calls; second trigger becomes a no-op or queues one follow-up fetch, not two concurrent ones. |

---

## 11. Scalability: 1,000 viewers vs 50,000 viewers

**50k online / 1k viewers:** almost anything works. Even un-batched per-event sockets would only be 1k fanout per presence change, which is trivial for Socket.IO. Your instinct to avoid full-profile broadcast is good practice but not yet load-bearing here.

**50k online / 50k viewers:** this is where Option B (push full profile per online-event to every viewer) becomes a real problem — each presence change is O(viewers) sends, so at even a modest churn rate (say 50 online-events/sec) you're at 2.5M profile-payload sends/sec. This is the scenario your instincts were right to worry about.

The thin-batched-signal design in §1 sidesteps this: regardless of viewer count or churn rate, each viewer receives at most one small JSON object per debounce window (e.g. 1–2/sec), and REST load is bounded by *how many viewers currently have a depleted buffer*, not by *how many presence events occurred*. This is the core scalability property you want: **cost scales with viewer demand, not with global churn.**

---

## 12. Option A vs B vs C

| | Option A (thin notify) | Option B (full profile via socket) | Option C (recommended: batched thin notify + REST cursor pull) |
|---|---|---|---|
| Socket payload size | Small | Large, grows with fanout | Small, fixed |
| Scales with viewer count × churn rate | Yes | No — multiplicative blowup | Yes |
| Source of truth for profile data | REST | Dual (socket + REST) — dedup complexity | REST only |
| Handles `hasMore=false` staleness correctly | Yes, if trigger fixed | Yes, but masks it by pushing anyway | Yes, by design |
| Extra REST calls under low churn | Slightly more (one per triggered event) | Fewer | Fewer (batched triggers, buffer-gated) |
| Implementation complexity | Low | Medium-high (dedup, ordering) | Low-medium |

Your plain Option A is *directionally* right; Option C is Option A with the two refinements (batching + buffer-depth gating) that make it hold up at 50k×50k scale.

---

## 13. Server pseudocode

```js
// on user connect
const sequence = await redis.incr('online:user:sequence');
await redis.zadd('online:users', sequence, userId);
scheduleRadarUpdate(); // debounced, coalesces bursts

// on user disconnect
await redis.zrem('online:users', userId);
scheduleRadarUpdate();

const scheduleRadarUpdate = debounce(async () => {
  const totalOnline = await redis.zcard('online:users');
  const latestSequence = await redis.get('online:user:sequence');
  io.to('radar').emit('radar:update', { totalOnline, latestSequence });
}, 500);

// REST endpoint
app.get('/radar/online', async (req, res) => {
  const cursor = Number(req.query.cursor) || 0;
  const limit = Math.min(Number(req.query.limit) || 100, 100);
  const raw = await redis.zrangebyscore('online:users', `(${cursor}`, '+inf', 'WITHSCORES', 'LIMIT', 0, limit);
  const users = await hydrateProfiles(raw); // pull from user:profile:<id> cache
  const totalOnline = await redis.zcard('online:users');
  const latestSequence = Number(await redis.get('online:user:sequence'));
  res.json({ users, nextCursor: latestSequence, totalOnline, latestSequence });
});
```

---

## 14. Client pseudocode

```ts
let buffer = new Map();
let cursor = 0;
let totalOnline = 0;
let isFetching = false;
const LOW_WATERMARK = 25;

async function fetchPage() {
  if (isFetching) return;
  isFetching = true;
  try {
    const res = await api.get(`/radar/online?cursor=${cursor}&limit=100`);
    for (const u of res.users) buffer.set(u.userId, u); // idempotent
    cursor = res.latestSequence;
    totalOnline = res.totalOnline;
  } finally {
    isFetching = false;
  }
}

function maybeRefill() {
  if (buffer.size < LOW_WATERMARK) fetchPage();
}

socket.on('radar:update', ({ totalOnline: t, latestSequence: s }) => {
  totalOnline = t;
  if (s > cursor) maybeRefill();
});

socket.on('connect', fetchPage); // catch-up on (re)connect

function onUserConsumedByUI(userId) {
  buffer.delete(userId);
  maybeRefill();
}
```

---

## 15. Summary of your 20 questions

1. Recommended architecture: Option C, hybrid thin-notify + REST-cursor-pull, batched.
2. Yes, Redis ZSET + sequence + cursor is a good design — keep it.
3. Yes, correct even though sequence grows forever — it's an event-order marker, not a rank, and doesn't need to be.
4. `hasMore` is only meaningful instantaneously; never treat it as permanent.
5. Return `users`, `nextCursor` (=`latestSequence`), `totalOnline`, `latestSequence`; `hasMore` optional/advisory.
6. No — `totalOnline` alone should never be the fetch trigger; local buffer depth + `latestSequence` vs `cursor` should be.
7. Notify only — never send full profiles through the hot presence-change path.
8. Cold start: covered in §7, works via cursor comparison, no special-casing needed.
9. Covered in §8 — already handled correctly by cursor semantics once the trigger is fixed.
10. All covered in §10.
11. Full profile via socket doesn't scale past moderate viewer counts — see §11.
12. 50k online / 1k viewers: almost anything works.
13. 50k online / 50k viewers: batching + buffer-gated pull is required.
14. Yes, batch `user:online`/offline into a single debounced `radar:update`.
15. Yes, use a dedicated `radar` room, join only while the screen is open.
16. Normal Socket.IO + Redis (with `@socket.io/redis-adapter` for multi-instance) is enough; no Kafka/NATS/Streams needed for this.
17. Missed socket events are a non-issue — the next event or a reconnect triggers a catch-up REST pull.
18. On reconnect: unconditionally issue one REST fetch from the current cursor.
19. No duplicate-source problem in Option C — profile data only ever enters via REST, so dedup is a non-issue (Map assignment is naturally idempotent).
20. Client state: `Map<userId,user>`, `cursor`, `totalOnline`, `isFetching` flag — no separate queue needed.

---

## Bottom line

Keep the Redis model. Fix the client trigger to be buffer-depth-driven instead of `totalOnline`-driven. Downgrade Socket.IO to a batched, room-scoped signal rather than a data channel. That combination is correct at 50k×50k and simple enough to ship as an MVP.