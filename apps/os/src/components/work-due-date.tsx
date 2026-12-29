import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { Text } from "@/components/kumo/text";
import { isWorkLate, workDate, workDue } from "@/lib/work-detail";

export function WorkDueDate({
	item,
}: {
	item: Pick<WorkItem, "dueDate" | "deadline" | "disposition">;
}) {
	const value = item.dueDate ?? item.deadline;
	if (!value) return null;
	const late = isWorkLate(item);
	return (
		<Text as="span" role="caption" tone={late ? "error" : "secondary"}>
			{item.dueDate ? "Due" : "Deadline:"}{" "}
			<time dateTime={value}>{workDate(value)}</time>
			{late ? ` · ${workDue(value)}` : ""}
		</Text>
	);
}
