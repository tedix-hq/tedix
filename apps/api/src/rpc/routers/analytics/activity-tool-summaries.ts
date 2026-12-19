import type {
	ActivityItem,
	ToolDescriptor,
} from "@tedix/api-contract/schemas/execution-drilldown-schemas";

export function buildToolSummaries(items: ActivityItem[]) {
	const byTool = new Map<
		string,
		{ tool: ToolDescriptor; count: number; errors: number }
	>();
	for (const item of items) {
		if (!item.tool) continue;
		const existing = byTool.get(item.tool.toolName) ?? {
			tool: item.tool,
			count: 0,
			errors: 0,
		};
		existing.count += 1;
		if (!item.success) existing.errors += 1;
		byTool.set(item.tool.toolName, existing);
	}
	return Array.from(byTool.values())
		.sort((a, b) => b.count - a.count || b.errors - a.errors)
		.slice(0, 6);
}
