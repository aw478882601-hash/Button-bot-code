'use strict';

const crypto = require('crypto');
const { runWorker } = require('../../lib/broadcast');

function isAuthorized(req) {
  const secret = process.env.CRON_SECRET_1;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(req.headers.authorization || '');
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

module.exports = async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  try {
    const result = await runWorker({ budgetMs: Number(process.env.WORKER_BUDGET_MS) || 45000 });
    return res.status(200).json(result);
  } catch (err) {
    console.error('Broadcast worker failed:', err.message);
    return res.status(500).json({ error: 'worker_failed' });
  }
};
