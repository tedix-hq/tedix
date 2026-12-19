/** Further Work items one approved proposal may create after the first. */
export const MAX_ADDITIONAL_WORK_ITEMS = 9;

/** Whether a tool is the canonical Work-creation tool, which may batch. */
export function isWorkCreateTool(toolName: string): boolean {
	return /(?:^|\.|__)create_work_items$/.test(toolName);
}
