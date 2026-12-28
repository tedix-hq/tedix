export const COMMITMENT_WAKE_SOURCE_VALUES = [
	"work_event",
	"work_approval",
	"tedi_approval",
	"interaction_response",
	"interaction",
	"gadget",
	"skill",
	"work_item",
	"memory",
] as const;
export type CommitmentWakeSource =
	(typeof COMMITMENT_WAKE_SOURCE_VALUES)[number];
