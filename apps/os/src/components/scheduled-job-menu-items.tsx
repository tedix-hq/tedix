import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import type {
	ScheduledJob,
	ScheduledJobChange,
} from "@/lib/scheduled-job-actions";

export function ScheduledJobMenuItems({
	row,
	changing,
	onChange,
	onEdit,
}: {
	row: ScheduledJob;
	changing: boolean;
	onChange: (change: ScheduledJobChange) => void;
	onEdit: (row: ScheduledJob) => void;
}) {
	const keepGoing =
		row.kind === "tedi" && row.canExtend ? (
			<DropdownMenuItem
				disabled={changing}
				onClick={() => onChange({ row, patch: { keepGoing: true } })}
			>
				Keep going
			</DropdownMenuItem>
		) : null;
	if (row.kind === "tedi" && !row.canControl) return keepGoing;
	return (
		<>
			{keepGoing}
			<DropdownMenuItem
				disabled={changing}
				onClick={() =>
					onChange({ row, action: row.enabled ? "pause" : "resume" })
				}
			>
				{row.enabled ? "Pause" : "Resume"}
			</DropdownMenuItem>
			<DropdownMenuItem
				disabled={changing || !row.enabled || !!row.pausedTediName}
				onClick={() => onChange({ row, action: "run_now" })}
			>
				Run now
			</DropdownMenuItem>
			{row.kind === "chat" || row.edit ? (
				<DropdownMenuItem disabled={changing} onClick={() => onEdit(row)}>
					Edit
				</DropdownMenuItem>
			) : null}
		</>
	);
}
