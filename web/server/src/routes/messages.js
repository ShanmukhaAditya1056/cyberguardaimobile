import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';

import { requireAuth } from '../middleware/auth.js';
import { asyncRoute } from '../middleware/errors.js';
import { BlockedSender, SmsThreat, THREAT_STATUSES } from '../models/messages.js';

/**
 * The web console's view of SMS threats synced from the user's phone.
 *
 * Session cookie only. Every query is filtered by the signed-in user, and a
 * record belonging to someone else answers 404 exactly like one that does not
 * exist, so ids cannot be probed to learn whether another account has data.
 */
const router = Router();

router.use(requireAuth);

const PAGE_SIZE = 50;

const notFound = (res) => res.status(404).json({ error: 'Not found' });

const listQuery = z.object({
  status: z.enum([...THREAT_STATUSES, 'all']).default('all'),
  before: z
    .string()
    .datetime({ offset: true })
    .transform((s) => new Date(s))
    .optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE).default(PAGE_SIZE),
});

router.get(
  '/',
  asyncRoute(async (req, res) => {
    const { status, before, limit } = listQuery.parse(req.query);
    const filter = { user: req.user._id };
    if (status !== 'all') filter.status = status;
    if (before) filter.detectedAt = { $lt: before };

    const docs = await SmsThreat.find(filter)
      .sort({ detectedAt: -1 })
      .limit(limit + 1);

    const page = docs.slice(0, limit);
    res.json({
      threats: page.map((d) => d.toPublic()),
      nextCursor:
        docs.length > limit ? page[page.length - 1].detectedAt.toISOString() : null,
    });
  }),
);

/** Blocking goes through POST /blocked, so it also covers the sender. */
const patchBody = z
  .object({ status: z.enum(['new', 'confirmed', 'false_positive']) })
  .strict();

router.patch(
  '/:id',
  asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return notFound(res);
    const { status } = patchBody.parse(req.body);

    const doc = await SmsThreat.findOneAndUpdate(
      { _id: req.params.id, user: req.user._id },
      { status, decidedAt: status === 'new' ? null : new Date() },
      { new: true },
    );
    if (!doc) return notFound(res);
    return res.json({ threat: doc.toPublic() });
  }),
);

router.delete(
  '/:id',
  asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return notFound(res);
    const { deletedCount } = await SmsThreat.deleteOne({
      _id: req.params.id,
      user: req.user._id,
    });
    if (!deletedCount) return notFound(res);
    return res.json({ ok: true });
  }),
);

router.get(
  '/blocked',
  asyncRoute(async (req, res) => {
    const blocked = await BlockedSender.find({ user: req.user._id })
      .sort({ createdAt: -1 })
      .limit(500);
    res.json({ blocked: blocked.map((b) => b.toPublic()) });
  }),
);

/**
 * Block the sender of one of the user's threats.
 *
 * Takes a threat id rather than a sender key: the console never sees keys, and
 * this way a block can only ever name a sender that actually messaged this
 * user. Every threat from that sender is marked blocked, and the phone picks
 * the block up on its next sync.
 */
router.post(
  '/blocked',
  asyncRoute(async (req, res) => {
    const { threatId } = z.object({ threatId: z.string() }).strict().parse(req.body);
    if (!mongoose.isValidObjectId(threatId)) return notFound(res);

    const user = req.user._id;
    const threat = await SmsThreat.findOne({ _id: threatId, user });
    if (!threat) return notFound(res);

    const { key, masked, kind } = threat.sender;
    const blocked = await BlockedSender.findOneAndUpdate(
      { user, key },
      { $setOnInsert: { user, key, masked, kind, createdAt: new Date() } },
      { upsert: true, new: true },
    );
    await SmsThreat.updateMany(
      { user, 'sender.key': key },
      { status: 'blocked', decidedAt: new Date() },
    );

    return res.status(201).json({ blocked: blocked.toPublic() });
  }),
);

/**
 * Unblock. Threats already marked blocked keep that status — it records the
 * decision made at the time — but new messages from the sender arrive as new.
 */
router.delete(
  '/blocked/:id',
  asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return notFound(res);
    const { deletedCount } = await BlockedSender.deleteOne({
      _id: req.params.id,
      user: req.user._id,
    });
    if (!deletedCount) return notFound(res);
    return res.json({ ok: true });
  }),
);

export default router;
