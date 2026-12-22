import { sql } from "drizzle-orm";

/**
 * Decision history: an event on a surface the decision model learns from that
 * is not a Feed impression. `personalDecisionHistory` and
 * `sharedDecisionHistory` are used verbatim by the partial indexes in
 * `learning-feedback.ts` and by the read, because SQLite requires the query to
 * state the index's condition. Changing the surfaces requires a migration that
 * rebuilds both indexes.
 */
export const decisionHistoryEvent = sql`surface IN ('decision_capture', 'agent_session_import', 'activity_feed', 'focus_feed', 'decision_deck', 'decision_deck_action', 'work_outcome', 'outbound_outcome', 'work_fix', 'decision_learning', 'decision_edit_preference', 'card_context') AND (surface <> 'focus_feed' OR event_kind <> 'delivered')`;
/**
 * The unary plus keeps the scope kind away from the general scope index, which
 * would otherwise walk every event of the person, impressions included.
 */
export const personalDecisionHistory = sql`+scope_kind = 'personal' AND ${decisionHistoryEvent}`;
export const sharedDecisionHistory = sql`scope_kind <> 'personal' AND ${decisionHistoryEvent}`;
