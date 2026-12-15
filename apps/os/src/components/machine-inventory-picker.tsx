import { Button } from "@/components/kumo/button";
import { KumoSelect } from "@/components/kumo/select";
import { type MachinePolicyInventory } from "@tedix/api-contract/schemas/tenant-tool-policy";

/** Stable select value for one active machine session in the policy inventory. */
export const machineInventoryKey = (
	item: MachinePolicyInventory["items"][number],
) =>
	JSON.stringify([
		item.principalId,
		item.sessionId,
		item.clientRecordId,
		item.mcpServerId,
	]);

export function MachineInventoryPicker({
	items,
	loading,
	error,
	value,
	onChange,
	onRefresh,
}: {
	items: MachinePolicyInventory["items"];
	loading: boolean;
	error: boolean;
	value: string;
	onChange: (value: string) => void;
	onRefresh: () => void;
}) {
	const choices = items.map((item) => ({
		value: machineInventoryKey(item),
		label: `${item.principalName} · session ${item.sessionId} · client ${item.clientRecordId}`,
	}));
	return (
		<>
			<KumoSelect
				label="Active machine session"
				placeholder="Choose a machine session"
				value={value}
				items={[{ value: "", label: "Choose a machine session" }, ...choices]}
				onValueChange={(next) => onChange(next ?? "")}
				disabled={loading || error}
				description={
					loading
						? "Loading active machines…"
						: items.length === 0
							? "No active machine sessions found among the 100 most recent registrations."
							: undefined
				}
				error={
					error
						? "Could not load machine sessions. Refresh and try again."
						: undefined
				}
			/>
			<Button variant="ghost" size="sm" onClick={onRefresh}>
				Refresh machine sessions
			</Button>
		</>
	);
}
