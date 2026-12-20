import { ToolCreateForm } from "./app-tool-create-form";

export { parseToolInputSchema } from "./app-tool-create-form";

export function ToolCreateDialog({
	appId,
	open,
	onOpenChange,
}: {
	appId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	// Mounted only while open, so each opening starts from an empty form.
	return open ? (
		<ToolCreateForm appId={appId} onClose={() => onOpenChange(false)} />
	) : null;
}
