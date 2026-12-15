import { KumoTabs } from "@/components/kumo/tabs";
import type {
	AdminConnectionsSearch,
	ConnectionStatusFilter,
} from "@/lib/admin-connections-search";

export function ConnectionsViewTabs({
	value,
	onChange,
}: {
	value: AdminConnectionsSearch["view"];
	onChange: (view: AdminConnectionsSearch["view"]) => void;
}) {
	return (
		<KumoTabs
			className="min-w-0"
			value={value ?? "accounts"}
			onValueChange={(next) => onChange(next as AdminConnectionsSearch["view"])}
			aria-label="Connections view"
			size="sm"
			tabs={[
				{
					value: "accounts",
					label: "Accounts",
					className: "type-tedix-control",
				},
				{
					value: "access",
					label: "Account access",
					className: "type-tedix-control",
				},
			]}
		/>
	);
}

export function ConnectionStatusTabs({
	value,
	onChange,
}: {
	value: ConnectionStatusFilter;
	onChange: (status: ConnectionStatusFilter) => void;
}) {
	return (
		<KumoTabs
			className="min-w-0"
			value={value}
			onValueChange={(next) => onChange(next as ConnectionStatusFilter)}
			aria-label="Account status"
			size="sm"
			tabs={[
				{ value: "all", label: "All", className: "type-tedix-control" },
				{
					value: "attention",
					label: "Needs attention",
					className: "type-tedix-control",
				},
				{ value: "used", label: "In use", className: "type-tedix-control" },
				{ value: "unused", label: "Unused", className: "type-tedix-control" },
			]}
		/>
	);
}
