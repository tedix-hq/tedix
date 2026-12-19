import type { ToolPolicy } from "@tedix/api-contract/schemas/tedi-config";
import { useState } from "react";
import { Switch } from "@/components/kumo/switch";
import { ToolPolicyControlsForm } from "@/components/tedi-tool-policy-controls-form";
import { ToolPolicyJsonForm } from "@/components/tedi-tool-policy-json-form";

/** What a tedi may do, edited with controls or, under Advanced, as JSON. */
export function ToolPolicySettingsForm({
	policy,
	disabled,
	canManageEgress,
	onSave,
}: {
	policy: ToolPolicy | null | undefined;
	disabled: boolean;
	canManageEgress: boolean;
	onSave: (policy: ToolPolicy) => void;
}) {
	const [advanced, setAdvanced] = useState(false);
	return (
		<div className="grid min-w-0 gap-4">
			<Switch
				label="Advanced: edit as JSON"
				checked={advanced}
				onCheckedChange={setAdvanced}
			/>
			{advanced ? (
				<ToolPolicyJsonForm
					policy={policy}
					disabled={disabled}
					onSave={onSave}
				/>
			) : (
				<ToolPolicyControlsForm
					policy={policy}
					disabled={disabled}
					canManageEgress={canManageEgress}
					onSave={onSave}
				/>
			)}
		</div>
	);
}
