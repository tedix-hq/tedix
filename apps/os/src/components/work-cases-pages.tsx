import { copyText } from "@/hooks/use-copy-text";
import { toast } from "@/components/kumo/toast";

export const CASE_STAGES = [
	"investigating",
	"planning",
	"executing",
	"monitoring",
	"closed",
] as const;

/** Plain names for an epic's stage; the stored values stay as they are. */
export const WORK_STREAM_STAGE_LABELS = {
	investigating: "Investigating",
	planning: "Planning",
	executing: "Executing",
	monitoring: "Monitoring",
	closed: "Closed",
} as const satisfies Record<(typeof CASE_STAGES)[number], string>;

/** Plain names for an epic's kind, in the order the create form offers them. */
export const WORK_EPIC_KIND_LABELS = {
	delivery: "Deliverable",
	investigation: "Investigation",
	incident: "Incident",
	customer: "Customer",
	opportunity: "Opportunity",
	legal: "Legal",
	operations: "Operations",
	other: "Other",
} as const;
export type WorkEpicKind = keyof typeof WORK_EPIC_KIND_LABELS;

export async function copyLink(value: string, done = "Link copied") {
	if (await copyText(value)) toast.success(done);
	else toast.warning("Copy it by hand; the clipboard is blocked");
}
