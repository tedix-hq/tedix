/**
 * Tedi-drafted replies to a human's open decision-capture question.
 *
 * Drafts are append-only proposals (`work_interaction_reply_drafts`); the
 * migration's insert guard admits a draft only for an open, quiet
 * (`triage.status = ok`, `urgency = later`, no urgent labels) user-targeted
 * decision-capture question and an active drafter tedi in the same
 * organization. A draft never answers anything: the human answers through
 * `work_interaction_responses` and cites the draft in response metadata as
 * `{ draftId, draftOutcome: "accepted" | "edited" | "replaced", editRatio }`,
 * which is what acceptance is measured from.
 *
 * `delivery` is decided by the API at insert: `review` (default) waits for
 * the human; `auto` may be sent without review under the turn-triage
 * `autoSend` guardrails, whose per-session budget is
 * {@link import("./reply-draft-reads").countConsecutiveAutoReplies}. Once a client has delivered an auto
 * draft to the asking session, {@link import("./reply-draft-writes").recordAutoReplyDelivery} answers the
 * question in the drafting tedi's name (`draftOutcome: "auto"`) so it leaves
 * the user's inbox; the user may still correct it (`metadata.corrects`).
 */

const REPLY_DRAFT_DELIVERIES = ["review", "auto"] as const;
export type ReplyDraftDelivery = (typeof REPLY_DRAFT_DELIVERIES)[number];

export const DECISION_CAPTURE_SCHEMA = "tedix.decision-capture.v1";
/** Response `metadata.source` of an answer the user typed to their agent. */
export const USER_REPLY_SOURCE = "user-reply";
/**
 * User `replyClass` values that follow an auto-sent reply rather than
 * redirect it. Any other class (or a missing one) on the user's follow-up
 * counts as an override.
 */
export const AUTO_REPLY_FOLLOW_CLASSES = [
	"continue",
	"approve",
	"ship",
	"fan-out",
] as const;

/**
 * User `replyClass` values that neither follow nor redirect an auto-sent
 * reply: a question about it ("what did the tedi suggest?") is not an override.
 */
export const AUTO_REPLY_NEUTRAL_CLASSES = ["question"] as const;
