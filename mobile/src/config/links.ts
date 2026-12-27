/**
 * Public links the app offers in its own chrome (not vendor data from the
 * kernel). Vendors served by an older kernel may not carry their own links, so
 * the phone keeps a copy of the few that matter.
 */

/** The user guide for the phone app, in the UI language. */
export const mobileGuideUrl = (zh: boolean) =>
  zh ? 'https://docs.cowagent.ai/zh/guide/mobile' : 'https://docs.cowagent.ai/guide/mobile';

/** Inferway sign-up (referral): a new account is registered here and gets a key on first sign-in. */
export const INFERWAY_SIGNUP_URL = 'https://inferway.ai/r/C8EJGF7G';

/** Inferway's top-up page, for when the daily free quota runs out. */
export const INFERWAY_TOPUP_URL = 'https://inferway.ai/console/billing';
