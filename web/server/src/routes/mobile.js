import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

import { analyzeUrl } from '../engines/phishingEngine.js';
import { getDomain } from '../engines/urlExtractor.js';
import { requireFirebaseBearer } from '../middleware/auth.js';
import { asyncRoute } from '../middleware/errors.js';
import { BlockedSender, SmsThreat } from '../models/messages.js';

/**
 * Routes the Android app calls, authenticated by a Firebase ID token.
 *
 * Signing in to the same Firebase account on the phone and in the browser is
 * the whole pairing step: both resolve to one user through `firebaseUid`.
 */
const router = Router();

router.use(requireFirebaseBearer);

// Per account, not per IP: a phone on mobile data shares its address with
// thousands of others behind carrier NAT.
router.use(
  rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => req.user._id.toString(),
    message: { error: 'Too many sync requests — slow down.' },
  }),
);

const MAX_BATCH = 50;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid id');

/**
 * One flagged message. `.strict()` is the privacy boundary: an upload carrying
 * any field not listed here — a message body above all — is rejected whole
 * rather than having the extra field silently dropped, so a client bug that
 * starts sending text fails loudly in testing instead of leaking in production.
 */
const threat = z
  .object({
    clientId: id,
    url: z.string().min(4).max(2048),
    sender: z
      .object({
        masked: z.string().min(1).max(40),
        kind: z.enum(['shortcode', 'number']),
        key: z.string().regex(/^[A-Za-z0-9:_.+-]{1,64}$/, 'Invalid sender key'),
      })
      .strict(),
    deviceScore: z.number().int().min(0).max(100),
    deviceReasons: z.array(z.string().max(200)).max(10).default([]),
    detectedAt: z
      .string()
      .datetime({ offset: true })
      .transform((s) => new Date(s))
      .refine(
        (d) => d.getTime() <= Date.now() + FUTURE_SKEW_MS,
        'detectedAt is in the future',
      ),
  })
  .strict();

const uploadBody = z
  .object({
    deviceId: id,
    threats: z.array(threat).min(1).max(MAX_BATCH),
  })
  .strict();

/**
 * Upload a batch of flagged messages.
 *
 * Each link is re-scored with the server's engine; the phone's score is kept
 * only for comparison. A retried upload is harmless: (user, deviceId,
 * clientId) is unique and only ever inserted once.
 */
router.post(
  '/threats',
  asyncRoute(async (req, res) => {
    const { deviceId, threats } = uploadBody.parse(req.body);
    const user = req.user._id;

    const blockedKeys = new Set(
      (
        await BlockedSender.find({
          user,
          key: { $in: threats.map((t) => t.sender.key) },
        })
          .select('key')
          .lean()
      ).map((b) => b.key),
    );

    const ops = threats.map((t) => {
      const result = analyzeUrl(t.url);
      return {
        updateOne: {
          filter: { user, deviceId, clientId: t.clientId },
          update: {
            $setOnInsert: {
              user,
              deviceId,
              clientId: t.clientId,
              sender: t.sender,
              url: result.url.slice(0, 2048),
              domain: getDomain(result.url) ?? '',
              isPhishing: result.isPhishing,
              confidence: result.confidence,
              shapReasons: result.shapReasons,
              triggeredRules: result.triggeredRules,
              deviceScore: t.deviceScore,
              deviceReasons: t.deviceReasons,
              // A sender the user already blocked arrives pre-triaged.
              status: blockedKeys.has(t.sender.key) ? 'blocked' : 'new',
              detectedAt: t.detectedAt,
              createdAt: new Date(),
            },
          },
          upsert: true,
        },
      };
    });

    const outcome = await SmsThreat.bulkWrite(ops, { ordered: false });
    res.status(201).json({
      accepted: outcome.upsertedCount,
      duplicates: threats.length - outcome.upsertedCount,
    });
  }),
);

/**
 * The user's decisions, for the phone to apply locally.
 *
 * Whole sets rather than changes since a cursor: both stay small, and a full
 * set needs no tombstones to carry an unblock or a reversed false positive.
 */
router.get(
  '/sync',
  asyncRoute(async (req, res) => {
    const user = req.user._id;
    const [blocked, falsePositiveDomains] = await Promise.all([
      BlockedSender.find({ user }).select('key').limit(500).lean(),
      SmsThreat.distinct('domain', { user, status: 'false_positive' }),
    ]);

    res.json({
      blockedSenders: blocked.map((b) => b.key),
      falsePositiveDomains: falsePositiveDomains.filter(Boolean).slice(0, 500),
      serverTime: new Date().toISOString(),
    });
  }),
);

export default router;
