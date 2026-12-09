import { User } from '../models/User.js';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Finds or creates the account behind a set of verified Firebase claims.
 *
 * Shared by the browser's one-time `/auth/session` exchange and the phone's
 * bearer-token routes, so the two can never disagree about who a person is:
 * one Firebase uid, one Mongo user, whichever device asks first.
 *
 * Adopting an existing local account by email is the sensitive step. It is
 * allowed only when Firebase has *verified* the address. Firebase lets anyone
 * register an email/password account for an address they do not own; without
 * this check, doing so for someone else's address and signing in here would
 * hand over that person's local account and everything synced to it.
 */
export async function resolveFirebaseUser(claims, { markLogin = false } = {}) {
  // Firebase allows an account with no email — phone and anonymous sign-in.
  // Neither is offered here, and history keyed by a blank address would
  // collide across users, so it is refused rather than half-supported.
  const email = claims.email?.toLowerCase().trim();
  if (!email) {
    throw httpError(
      400,
      'That sign-in method has no email address, which this app needs.',
    );
  }

  let user = await User.findOne({ firebaseUid: claims.uid });

  if (!user) {
    const existing = await User.findOne({ email });
    if (existing) {
      if (claims.email_verified !== true) {
        throw httpError(
          409,
          'An account with this email already exists. Verify your email ' +
            'address (check your inbox for the link), then sign in again.',
        );
      }
      // Same person, previously registered locally with this address: adopt
      // the existing account rather than stranding its history behind a
      // second one.
      existing.firebaseUid = claims.uid;
      user = existing;
    } else {
      user = new User({ email, firebaseUid: claims.uid });
    }
  }

  // Keep the address in step: changing it in Firebase must not leave this
  // record pointing at the old one.
  user.email = email;
  if (!user.displayName && claims.name) {
    user.displayName = String(claims.name).slice(0, 80);
  }
  if (markLogin) user.lastLoginAt = new Date();

  // A no-op when nothing changed, which is the common case for the phone's
  // per-request lookups.
  await user.save();
  return user;
}
