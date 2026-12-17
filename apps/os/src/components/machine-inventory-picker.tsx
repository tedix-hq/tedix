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

/** Options labelled by principal name, numbered when a name repeats; ids stay in the value. */
export function machineInventoryChoices(
	items: MachinePolicyInventory["items"],
) {
	const totals = new Map<string, number>();
	for (const item of items) {
		totals.set(item.principalName, (totals.get(item.principalName) ?? 0) + 1);
	}
	const seen = new Map<string, number>();
	return items.map((item) => {
		const ordinal = (seen.get(item.principalName) ?? 0) + 1;
		seen.set(item.principalName, ordinal);
		return {
			value: machineInventoryKey(item),
			label:
				(totals.get(item.principalName) ?? 0) > 1
					? `${item.principalName} #${ordinal}`
					: item.principalName,
		};
	});
}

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
	const choices = machineInventoryChoices(items);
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
					!loading && items.length === 0
						? "No active machine sessions found among the 100 most recent registrations."
						: undefined
				}
				error={
					error
						? "Could not load machine sessions. Refresh and try again."
						: undefined
				}
			/>
			<Button
				variant="ghost"
				size="sm"
				disabled={loading}
				loading={loading}
				onClick={onRefresh}
			>
				Refresh machine sessions
			</Button>
		</>
	);
}
