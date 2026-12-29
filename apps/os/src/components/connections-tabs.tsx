import { useNavigate } from "@tanstack/react-router";
import { KumoSelect } from "@/components/kumo/select";
import { KumoTabs } from "@/components/kumo/tabs";
import type { ConnectionStatusFilter } from "@/lib/admin-connections-search";
import { isLocalSession } from "@/lib/local-inference";

export type ConnectionsTab = "organization" | "personal" | "access";

const CONNECTIONS_TABS: readonly { value: ConnectionsTab; label: string }[] = [
	{ value: "organization", label: "Organization" },
	{ value: "personal", label: "Only you" },
	{ value: "access", label: "Account access" },
];

/**
 * The one tab bar on Connections: the organization's accounts, your own,
 * and who may use each account. Each tab keeps its existing address.
 */
export function ConnectionsTabs({
	value,
	tabs,
}: {
	value: ConnectionsTab;
	tabs: readonly ConnectionsTab[];
}) {
	const navigate = useNavigate();
	if (tabs.length < 2) return null;
	return (
		<KumoTabs
			variant="underline"
			className="min-w-0"
			value={value}
			onValueChange={(next) => {
				if (next === "personal") void navigate({ to: "/account/connections" });
				else
					void navigate({
						to: "/admin/connections",
						search: next === "access" ? { view: "access" } : {},
					});
			}}
			aria-label="Connections sections"
			tabs={CONNECTIONS_TABS.filter((tab) => tabs.includes(tab.value)).map(
				(tab) =>
					tab.value === "organization" && isLocalSession()
						? { ...tab, label: "On this Mac" }
						: tab,
			)}
		/>
	);
}

const STATUS_LABELS: Partial<Record<ConnectionStatusFilter, string>> = {
	all: "All accounts",
	attention: "Needs attention",
	used: "In use",
	unused: "Unused",
};
const STATUS_OPTIONS = ["all", "attention", "used", "unused"] as const;

export function ConnectionStatusSelect({
	value,
	onChange,
}: {
	value: ConnectionStatusFilter;
	onChange: (status: ConnectionStatusFilter) => void;
}) {
	return (
		<KumoSelect
			aria-label="Account status"
			className="w-full sm:w-44"
			value={value}
			renderValue={(status) => STATUS_LABELS[status] ?? STATUS_LABELS.all}
			onValueChange={(status) => {
				if (status) onChange(status);
			}}
		>
			{STATUS_OPTIONS.map((status) => (
				<KumoSelect.Option key={status} value={status}>
					{STATUS_LABELS[status]}
				</KumoSelect.Option>
			))}
		</KumoSelect>
	);
}
