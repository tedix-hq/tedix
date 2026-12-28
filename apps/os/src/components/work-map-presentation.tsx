import type { WorkMapSignalKind } from "@tedix/api-contract/schemas/work-map";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { formatDurationMs } from "@/lib/time";

const SIGNAL_LABEL: Record<WorkMapSignalKind, string> = {
	stalled: "Stalled",
	held: "Held",
	waiting_on_person: "Waiting on a person",
	waiting_on_agent: "Waiting on an agent",
	waiting_for_approval: "Needs approval",
	blocked: "Blocked",
	overlap: "Overlap",
	conflict: "Duplicate",
	orphan: "No purpose",
};
const SIGNAL_VARIANT: Record<WorkMapSignalKind, BadgeVariant> = {
	stalled: "warning",
	held: "error",
	waiting_on_person: "info",
	waiting_on_agent: "info",
	waiting_for_approval: "info",
	blocked: "warning",
	overlap: "warning",
	conflict: "warning",
	orphan: "secondary",
};

export function WorkMapSignalBadge({ kind }: { kind: WorkMapSignalKind }) {
	return <Badge variant={SIGNAL_VARIANT[kind]}>{SIGNAL_LABEL[kind]}</Badge>;
}

export const workMapElapsed = (iso: string, now: number) =>
	formatDurationMs(Math.max(0, now - Date.parse(iso)));
