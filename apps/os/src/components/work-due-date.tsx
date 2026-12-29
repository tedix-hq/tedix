import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { Text } from "@/components/kumo/text";
import { workDate } from "@/lib/work-detail";

export function WorkDueDate({
	item,
}: {
	item: Pick<WorkItem, "dueDate" | "deadline">;
}) {
	const value = item.dueDate ?? item.deadline;
	if (!value) return null;
	return (
		<Text as="span" role="caption" tone="secondary">
			{item.dueDate ? "Due" : "Deadline:"}{" "}
			<time dateTime={value}>{workDate(value)}</time>
		</Text>
	);
}
