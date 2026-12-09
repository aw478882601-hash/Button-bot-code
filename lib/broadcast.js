'use strict';

// =================================================================
// |   Broadcast queue (cursor based)                               |
// |   One row per broadcast. The row stores where the worker       |
// |   stopped (cursor) instead of one row per recipient.           |
// =================================================================

const crypto = require('crypto');
const axios = require('axios');
const { Pool } = require('pg');

const TELEGRAM_API = `${process.env.TELEGRAM_API_URL || 'https://api.telegram.org'}/bot${process.env.BOT_TOKEN}`;

const RATE_PER_SEC = Number(process.env.BROADCAST_RATE_PER_SEC) || 25; // Telegram's soft limit is ~30/s
const BATCH_SIZE = Number(process.env.BROADCAST_BATCH_SIZE) || 20;
const BROADCAST_TTL_HOURS = Number(process.env.BROADCAST_TTL_HOURS) || 24;
const UNPIN_TTL_HOURS = 72;

const LEASE_SECONDS = 60;
const MAX_RETRY_PASSES = 5;
const MAX_RETRY_LIST = 2000;
const MAX_INLINE_WAIT_MS = 15000;
const HARD_DEADLINE_EXTRA_MS = 10000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let workerPool;
function getPool() {
  if (!workerPool) {
    workerPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
      max: 5,
    });
    // An idle connection dropped by the pooler must not crash the function.
    workerPool.on('error', (err) => console.error('Broadcast pool error:', err.message));
  }
  return workerPool;
}

// -----------------------------------------------------------------
// Enqueue (called from the bot webhook)
// -----------------------------------------------------------------

async function createJob(client, { kind, messages, triggeredBy, ttlHours }) {
  const recipientFilter = kind === 'unpin_all' ? 'AND pinned_alert_id IS NOT NULL' : '';

  const counted = await client.query(
    `SELECT count(*)::int AS n FROM public.users WHERE banned = false ${recipientFilter}`
  );
  const total = counted.rows[0].n;

  const created = await client.query(
    `INSERT INTO public.broadcasts (kind, messages, triggered_by, total, expires_at)
     VALUES ($1, $2::jsonb, $3, $4, now() + ($5::float8 * interval '1 hour'))
     RETURNING id`,
    [kind, JSON.stringify(messages), String(triggeredBy), total, ttlHours]
  );
  return { id: created.rows[0].id, total };
}

async function enqueueBroadcast(client, { messages, triggeredBy, ttlHours = BROADCAST_TTL_HOURS }) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('enqueueBroadcast: messages must be a non-empty array');
  }
  return createJob(client, { kind: 'broadcast', messages, triggeredBy, ttlHours });
}

async function enqueueUnpinAll(client, triggeredBy) {
  return createJob(client, { kind: 'unpin_all', messages: [], triggeredBy, ttlHours: UNPIN_TTL_HOURS });
}

// -----------------------------------------------------------------
// Telegram
// -----------------------------------------------------------------

async function telegram(method, payload) {
  try {
    const res = await axios.post(`${TELEGRAM_API}/${method}`, payload, {
      timeout: 10000,
      validateStatus: () => true,
    });
    const body = res.data || {};
    if (body.ok) return { ok: true };
    return {
      ok: false,
      code: body.error_code || res.status,
      description: body.description || '',
      retryAfter: body.parameters && body.parameters.retry_after,
    };
  } catch (err) {
    return { ok: false, code: 0, description: err.message };
  }
}

function classify(result) {
  if (result.ok) return 'ok';
  if (result.code === 429) return 'rate_limited';
  if (
    result.code === 403 ||
    (result.code === 400 && /chat not found|user not found|chat_id is empty/i.test(result.description))
  ) {
    return 'unreachable';
  }
  if (result.code === 0 || result.code >= 500) return 'transient';
  return 'failed';
}

const MEDIA_METHODS = {
  photo: ['sendPhoto', 'photo'],
  video: ['sendVideo', 'video'],
  document: ['sendDocument', 'document'],
  audio: ['sendAudio', 'audio'],
  voice: ['sendVoice', 'voice'],
};

function buildCall(message, chatId) {
  const entities = Array.isArray(message.entities) && message.entities.length ? message.entities : undefined;

  if (message.type === 'poll') {
    return ['forwardMessage', {
      chat_id: chatId,
      from_chat_id: message.caption,
      message_id: Number(message.content),
    }];
  }
  if (message.type === 'text') {
    return ['sendMessage', { chat_id: chatId, text: message.content, entities }];
  }
  const media = MEDIA_METHODS[message.type];
  if (media) {
    return [media[0], {
      chat_id: chatId,
      [media[1]]: message.content,
      caption: message.caption || undefined,
      caption_entities: entities,
    }];
  }
  return null;
}

function toChatId(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : String(value);
}

// Global pacing for every Telegram call made during one worker run.
// take() resolves false when the call cannot be made within this run.
function createLimiter(ratePerSec, hardDeadline) {
  const gapMs = 1000 / ratePerSec;
  let nextSlot = 0;
  let pauseUntil = 0;
  return {
    async take() {
      const now = Date.now();
      const slot = Math.max(now, nextSlot, pauseUntil);
      if (slot - now > MAX_INLINE_WAIT_MS || slot > hardDeadline) return false;
      nextSlot = slot + gapMs;
      if (slot > now) await sleep(slot - now);
      return true;
    },
    pause(ms) {
      pauseUntil = Math.max(pauseUntil, Date.now() + ms + 500);
    },
    pausedForMs() {
      return Math.max(0, pauseUntil - Date.now());
    },
  };
}

// Returns 'ok' | 'unreachable' | 'failed' | 'retry' ('retry' = could not finish now, try again later).
async function sendCall(method, payload, run) {
  let transientTries = 0;
  let rateTries = 0;
  for (;;) {
    if (!(await run.limiter.take())) return 'retry';
    const result = await telegram(method, payload);
    const kind = classify(result);

    if (kind === 'ok' || kind === 'unreachable' || kind === 'failed') return kind;

    if (kind === 'rate_limited') {
      const waitMs = (result.retryAfter || 5) * 1000;
      run.limiter.pause(waitMs);
      if (waitMs > MAX_INLINE_WAIT_MS || ++rateTries > 3) return 'retry';
      continue;
    }

    if (++transientTries >= 3) return 'retry';
    await sleep(500 * 3 ** (transientTries - 1));
  }
}

// -----------------------------------------------------------------
// Delivery to one user
// -----------------------------------------------------------------

async function deliver(job, user, startIndex, run) {
  const chatId = toChatId(user.chat_id);
  for (let i = startIndex; i < job.messages.length; i++) {
    const call = buildCall(job.messages[i], chatId);
    if (!call) continue;

    const kind = await sendCall(call[0], call[1], run);
    if (kind === 'ok') continue;
    if (kind === 'unreachable') return { status: 'blocked' };
    if (kind === 'failed') return { status: 'failed' };
    return { status: 'retry', index: i };
  }
  return { status: 'sent' };
}

async function unpin(db, user, run) {
  let status = 'sent';
  if (user.pinned_alert_id) {
    const kind = await sendCall(
      'unpinChatMessage',
      { chat_id: toChatId(user.chat_id), message_id: Number(user.pinned_alert_id) },
      run
    );
    if (kind === 'retry') return { status: 'retry', index: 0 };
    if (kind === 'unreachable') status = 'blocked';
    else if (kind === 'failed') status = 'failed';
  }
  await db.query('UPDATE public.users SET pinned_alert_id = NULL WHERE id = $1', [user.id]);
  return { status };
}

// entries: [{ user, index, passes }]. Runs them concurrently, paced by the shared limiter.
async function deliverGroup(db, job, entries, run) {
  const tally = { sent: 0, blocked: 0, failed: 0, retry: [] };
  await Promise.all(
    entries.map(async ({ user, index, passes }) => {
      let outcome;
      try {
        outcome = job.kind === 'unpin_all' ? await unpin(db, user, run) : await deliver(job, user, index, run);
      } catch (err) {
        console.error('Delivery error:', err.message);
        outcome = { status: 'retry', index };
      }
      if (outcome.status === 'retry') {
        tally.retry.push({ id: String(user.id), i: outcome.index, p: passes });
      } else {
        tally[outcome.status]++;
      }
      run.processed++;
    })
  );
  return tally;
}

// -----------------------------------------------------------------
// Job progress (compare-and-swap on `version`)
// -----------------------------------------------------------------

async function nextUsers(db, job, limit) {
  const pinnedFilter = job.kind === 'unpin_all' ? 'AND pinned_alert_id IS NOT NULL' : '';
  if (job.cursor === null) {
    return db.query(
      `SELECT id, chat_id, pinned_alert_id FROM public.users
       WHERE banned = false ${pinnedFilter}
       ORDER BY id LIMIT $1`,
      [limit]
    );
  }
  return db.query(
    `SELECT id, chat_id, pinned_alert_id FROM public.users
     WHERE banned = false ${pinnedFilter} AND id > $2
     ORDER BY id LIMIT $1`,
    [limit, job.cursor]
  );
}

async function commit(db, job, { cursor, tally, retry }) {
  // The retry list is bounded: anything beyond the cap, or retried too many times, counts as failed.
  let failedExtra = 0;
  const kept = [];
  for (const entry of retry) {
    if (entry.p >= MAX_RETRY_PASSES || kept.length >= MAX_RETRY_LIST) failedExtra++;
    else kept.push(entry);
  }

  const res = await db.query(
    `UPDATE public.broadcasts
     SET cursor = $3, sent = sent + $4, blocked = blocked + $5, failed = failed + $6,
         retry = $7::jsonb, version = version + 1
     WHERE id = $1 AND version = $2 AND status = 'active'
     RETURNING version`,
    [job.id, job.version, cursor, tally.sent, tally.blocked, tally.failed + failedExtra, JSON.stringify(kept)]
  );
  if (res.rowCount !== 1) return false; // cancelled, expired, or another worker moved it

  job.version = res.rows[0].version;
  job.cursor = cursor;
  job.retry = kept;
  return true;
}

// Retries users whose delivery could not finish earlier (long rate limits, Telegram 5xx).
async function retryPass(db, job, run) {
  const found = await db.query(
    'SELECT id, chat_id, pinned_alert_id FROM public.users WHERE banned = false AND id = ANY($1)',
    [job.retry.map((entry) => entry.id)]
  );
  const byId = new Map(found.rows.map((user) => [String(user.id), user]));
  const entries = job.retry
    .filter((entry) => byId.has(entry.id))
    .map((entry) => ({ user: byId.get(entry.id), index: entry.i, passes: entry.p + 1 }));

  const tally = await deliverGroup(db, job, entries, run);
  return commit(db, job, { cursor: job.cursor, tally, retry: tally.retry });
}

async function mainBatch(db, job, run) {
  const res = await nextUsers(db, job, BATCH_SIZE);
  if (res.rows.length === 0) return 'exhausted';

  const users = res.rows;
  const tally = await deliverGroup(db, job, users.map((user) => ({ user, index: 0, passes: 0 })), run);
  const ok = await commit(db, job, {
    cursor: String(users[users.length - 1].id),
    tally,
    retry: [...job.retry, ...tally.retry],
  });
  return ok ? 'ok' : 'lost';
}

async function finish(db, job) {
  await db.query(
    `UPDATE public.broadcasts
     SET status = 'completed', completed_at = now(), version = version + 1
     WHERE id = $1 AND version = $2 AND status = 'active'`,
    [job.id, job.version]
  );
}

// Returns 'done' when the broadcast is finished and the next one can start, otherwise 'stop'.
async function processJob(db, job, run, state) {
  if (job.retry.length > 0 && !state.retried.has(job.id)) {
    state.retried.add(job.id);
    if (!(await retryPass(db, job, run))) return 'stop';
  }

  while (Date.now() < run.budgetEnd && run.limiter.pausedForMs() <= MAX_INLINE_WAIT_MS) {
    if (!(await renewLease(db, run.holder))) return 'stop';

    const result = await mainBatch(db, job, run);
    if (result === 'lost') return 'stop';
    if (result === 'exhausted') {
      if (job.retry.length > 0) return 'stop'; // leftovers are retried at the start of the next run
      await finish(db, job);
      return 'done';
    }
  }
  return 'stop';
}

// -----------------------------------------------------------------
// Worker plumbing
// -----------------------------------------------------------------

async function acquireLease(db, holder) {
  const res = await db.query(
    `INSERT INTO public.broadcast_worker_lease AS l (name, holder, locked_until)
     VALUES ('main', $1, now() + ($2::int * interval '1 second'))
     ON CONFLICT (name) DO UPDATE
       SET holder = EXCLUDED.holder, locked_until = EXCLUDED.locked_until
       WHERE l.locked_until < now()
     RETURNING holder`,
    [holder, LEASE_SECONDS]
  );
  return res.rowCount === 1;
}

async function renewLease(db, holder) {
  const res = await db.query(
    `UPDATE public.broadcast_worker_lease
     SET locked_until = now() + ($2::int * interval '1 second')
     WHERE name = 'main' AND holder = $1`,
    [holder, LEASE_SECONDS]
  );
  return res.rowCount === 1;
}

async function releaseLease(db, holder, pauseMs) {
  await db.query(
    `UPDATE public.broadcast_worker_lease
     SET locked_until = now() - interval '1 second',
         paused_until = CASE WHEN $2::float8 > 0
                             THEN now() + ($2::float8 * interval '1 millisecond')
                             ELSE paused_until END
     WHERE name = 'main' AND holder = $1`,
    [holder, pauseMs]
  );
}

// A long Telegram rate limit pauses every worker run until it is over.
async function isPaused(db) {
  const res = await db.query(
    `SELECT paused_until IS NOT NULL AND paused_until > now() AS paused
     FROM public.broadcast_worker_lease WHERE name = 'main'`
  );
  return res.rows.length === 1 && res.rows[0].paused;
}

async function getActiveJob(db) {
  const res = await db.query(
    `SELECT id, kind, messages, cursor, retry, version
     FROM public.broadcasts WHERE status = 'active' ORDER BY id LIMIT 1`
  );
  return res.rows[0] || null;
}

// A broadcast past its expiry is closed and never sent late.
async function expireOverdue(db) {
  await db.query(
    `UPDATE public.broadcasts
     SET status = 'expired', completed_at = now(), version = version + 1
     WHERE status = 'active' AND expires_at <= now()`
  );
}

// Replaces the old Apps Script time trigger: when the alert's duration is over,
// clear it and queue the unpin job in one transaction, so it can only happen once.
async function enqueueExpiredAlertUnpin(db) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const expired = await client.query(
      `UPDATE public.settings
       SET alert_message = NULL, alert_message_set_at = NULL, alert_duration_hours = NULL
       WHERE id = 1
         AND alert_message IS NOT NULL
         AND alert_message_set_at IS NOT NULL
         AND alert_duration_hours IS NOT NULL
         AND alert_message_set_at + (alert_duration_hours * interval '1 hour') <= now()
       RETURNING id`
    );
    if (expired.rowCount === 1) {
      await createJob(client, {
        kind: 'unpin_all',
        messages: [],
        triggeredBy: process.env.SUPER_ADMIN_ID || 'system',
        ttlHours: UNPIN_TTL_HOURS,
      });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function sendPendingReports(db) {
  const res = await db.query(
    `UPDATE public.broadcasts
     SET report_sent = true
     WHERE status IN ('completed', 'expired') AND report_sent = false
     RETURNING id, kind, status, triggered_by, total, sent, blocked, failed`
  );

  for (const job of res.rows) {
    if (!/^-?\d+$/.test(job.triggered_by)) continue;

    const isBroadcast = job.kind === 'broadcast';
    const label = isBroadcast ? 'بث الرسائل' : 'إلغاء تثبيت التنبيهات';
    let text =
      job.status === 'expired'
        ? `⏱ <b>توقفت مهمة ${label} لانتهاء صلاحيتها</b>\n\n`
        : `🎉 <b>اكتملت مهمة ${label}</b> 🎉\n\n`;
    text +=
      `✅ <b>${isBroadcast ? 'وصلت' : 'تم إلغاء التثبيت'}:</b> ${job.sent} من ${job.total} مستخدم\n` +
      `🚫 <b>حظروا البوت أو حذفوا حساباتهم:</b> ${job.blocked}\n` +
      `❌ <b>فشل:</b> ${job.failed}`;
    await telegram('sendMessage', { chat_id: job.triggered_by, text, parse_mode: 'HTML' });
  }
}

// -----------------------------------------------------------------
// Worker entry point
// -----------------------------------------------------------------

async function runWorker({ budgetMs = 45000 } = {}) {
  const db = getPool();
  const holder = crypto.randomUUID();

  if (!(await acquireLease(db, holder))) return { status: 'busy' };

  const startedAt = Date.now();
  const run = {
    holder,
    processed: 0,
    budgetEnd: startedAt + budgetMs,
    limiter: createLimiter(RATE_PER_SEC, startedAt + budgetMs + HARD_DEADLINE_EXTRA_MS),
  };
  const state = { retried: new Set() };
  let status = 'ok';

  try {
    if (await isPaused(db)) {
      status = 'paused';
    } else {
      await expireOverdue(db);
      await enqueueExpiredAlertUnpin(db);

      while (Date.now() < run.budgetEnd) {
        const job = await getActiveJob(db);
        if (!job) break;
        if ((await processJob(db, job, run, state)) !== 'done') break;
      }
      await sendPendingReports(db);
    }
  } finally {
    await releaseLease(db, holder, run.limiter.pausedForMs()).catch(() => {});
  }

  return { status, processed: run.processed, elapsedMs: Date.now() - startedAt };
}

module.exports = { enqueueBroadcast, enqueueUnpinAll, runWorker };
