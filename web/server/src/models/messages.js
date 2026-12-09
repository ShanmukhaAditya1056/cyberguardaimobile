import mongoose from 'mongoose';

/**
 * SMS threats synced from the phone, and the senders a user has blocked.
 *
 * Only messages the phone already flagged ever arrive here, and only their
 * link and a masked sender — never the message text. The upload schema in
 * `routes/mobile.js` refuses anything else, so this collection cannot quietly
 * become a copy of someone's inbox.
 *
 * Retention matches the rest of the history: 90 days, enforced by TTL.
 */

const RETENTION_SECONDS = 90 * 24 * 60 * 60;

export const THREAT_STATUSES = ['new', 'confirmed', 'false_positive', 'blocked'];

const userRef = {
  type: mongoose.Schema.Types.ObjectId,
  ref: 'User',
  required: true,
  index: true,
};

const senderSchema = new mongoose.Schema(
  {
    /** What the console shows: `VM-HDFCBK`, or `••••••••12` for a number. */
    masked: { type: String, required: true, maxlength: 40 },
    kind: { type: String, required: true, enum: ['shortcode', 'number'] },
    /**
     * Stable key for blocking. A shortcode is its own key; a phone number is
     * an HMAC computed on the device, so the number itself never arrives.
     */
    key: { type: String, required: true, maxlength: 64 },
  },
  { _id: false },
);

const smsThreatSchema = new mongoose.Schema(
  {
    user: userRef,
    /** Random per-install ID, so two phones on one account stay distinct. */
    deviceId: { type: String, required: true, maxlength: 64 },
    /** The phone's ID for this detection; makes retried uploads idempotent. */
    clientId: { type: String, required: true, maxlength: 64 },
    sender: { type: senderSchema, required: true },

    url: { type: String, required: true, maxlength: 2048 },
    domain: { type: String, default: '', maxlength: 253 },

    /**
     * The server's own verdict. Every link is re-scored here with the same
     * engine the scanners use, so the breakdown the console shows is real and
     * the phone only has to send the URL.
     */
    isPhishing: { type: Boolean, required: true },
    confidence: { type: Number, min: 0, max: 100, required: true },
    shapReasons: { type: [mongoose.Schema.Types.Mixed], default: [] },
    triggeredRules: { type: [String], default: [] },

    /** What the phone's detector said, kept for comparison only. */
    deviceScore: { type: Number, min: 0, max: 100, default: 0 },
    deviceReasons: { type: [String], default: [] },

    status: { type: String, enum: THREAT_STATUSES, default: 'new' },
    decidedAt: { type: Date },

    detectedAt: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now, expires: RETENTION_SECONDS },
  },
  { versionKey: false },
);

smsThreatSchema.index({ user: 1, deviceId: 1, clientId: 1 }, { unique: true });
smsThreatSchema.index({ user: 1, status: 1, detectedAt: -1 });
smsThreatSchema.index({ user: 1, 'sender.key': 1 });

/** Shape sent to the console: no user id, no blocking key. */
smsThreatSchema.methods.toPublic = function toPublic() {
  return {
    id: this._id.toString(),
    sender: { masked: this.sender.masked, kind: this.sender.kind },
    url: this.url,
    domain: this.domain,
    isPhishing: this.isPhishing,
    confidence: this.confidence,
    shapReasons: this.shapReasons,
    triggeredRules: this.triggeredRules,
    deviceScore: this.deviceScore,
    deviceReasons: this.deviceReasons,
    status: this.status,
    decidedAt: this.decidedAt,
    detectedAt: this.detectedAt,
  };
};

const blockedSenderSchema = new mongoose.Schema(
  {
    user: userRef,
    key: { type: String, required: true, maxlength: 64 },
    masked: { type: String, required: true, maxlength: 40 },
    kind: { type: String, required: true, enum: ['shortcode', 'number'] },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

blockedSenderSchema.index({ user: 1, key: 1 }, { unique: true });

blockedSenderSchema.methods.toPublic = function toPublic() {
  return {
    id: this._id.toString(),
    masked: this.masked,
    kind: this.kind,
    createdAt: this.createdAt,
  };
};

export const SmsThreat = mongoose.model('SmsThreat', smsThreatSchema);
export const BlockedSender = mongoose.model('BlockedSender', blockedSenderSchema);
