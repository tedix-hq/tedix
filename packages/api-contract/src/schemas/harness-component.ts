import * as z from "zod";

/**
 * The harness components that can change and therefore force a version bump
 * (component attribution / extended blameChain). Used as the canonical key set for the
 * `components` content-hash record so attribution and version diffing share a
 * vocabulary. The record itself stays open (`z.record`) so new components do
 * not require a schema change, but these are the well-known names.
 */
export const HarnessComponentSchema = z.enum([
	"model",
	"context_policy",
	"retrieval_policy",
	"skill_policy",
	"mcp_routing",
	"directive_set",
	"crystallizer",
	"rationale_bridge",
	"prompt_template",
	"memory_schema",
	"approval_policy",
	"budget_policy",
	"artifact_rendering",
	"graph_projection",
	"attention_router",
	"workstation_profile",
	"environment_policy",
	"tool_connector_policy",
	// Agent-loop control: max tool rounds per turn + final-step stop rule. Stamped
	// so loop behaviour is versioned/auditable, not a buried runtime constant.
	"loop_policy",
]);
export type HarnessComponent = z.infer<typeof HarnessComponentSchema>;
