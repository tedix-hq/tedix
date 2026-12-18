import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plugs, Plus } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { PageSection } from "@/components/kumo/page";
import { TableHead } from "@/components/kumo/table";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { appAdaptersListQueryOptions } from "@/lib/query-options/apps";
import {
	AppTabTable,
	AppTabHeader,
	AppTabEmpty,
	AppTabError,
	AppTabLoading,
} from "./app-detail-tab-shared";
import { AdapterCreateDialog } from "./app-adapter-create-dialog";
import { AdapterRow } from "./app-adapter-row";

export function AppAdaptersSection({
	appId,
	canManage,
}: {
	appId: string;
	canManage: boolean;
}) {
	const [addingAdapter, setAddingAdapter] = useState(false);
	const adapters = useQuery({
		...appAdaptersListQueryOptions(appId),
		enabled: appId.length > 0,
		staleTime: 30_000,
	});
	const adapterRows = adapters.data?.data ?? [];
	const enabledCount = adapters.data
		? adapterRows.filter((adapter) => adapter.enabled !== false).length
		: undefined;
	const adapterNextStep = canManage
		? "Select Add adapter to get started."
		: "Ask someone with the Update apps permission to add an adapter.";
	return (
		<PageSection aria-labelledby="app-adapters-title">
			<AppTabHeader
				id="app-adapters-title"
				title="Adapters"
				description="Execution adapters available to route tool calls."
				actions={
					<>
						<Badge variant="secondary">
							<span aria-hidden="true">{enabledCount ?? "—"}</span>
							<span className="sr-only">
								{enabledCount === undefined
									? "Enabled adapter count unavailable"
									: `${enabledCount} enabled ${enabledCount === 1 ? "adapter" : "adapters"}`}
							</span>
						</Badge>
						<Button
							size="sm"
							variant="outline"
							icon={<Plus size={14} />}
							title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
							disabled={!canManage}
							onClick={() => setAddingAdapter(true)}
						>
							Add adapter
						</Button>
					</>
				}
			/>
			<AdapterCreateDialog
				appId={appId}
				open={addingAdapter}
				onOpenChange={setAddingAdapter}
			/>
			{adapters.isPending && <AppTabLoading label="Loading adapters" />}
			{adapters.isError && (
				<AppTabError title="Adapters are unavailable" query={adapters} />
			)}
			{adapters.data && adapterRows.length === 0 && (
				<AppTabEmpty
					icon={<Plugs size={20} />}
					title="No adapters configured"
					description={`Adapters tell Tedix where to send this app’s tool requests. ${adapterNextStep}`}
				/>
			)}
			{adapterRows.length > 0 && (
				<AppTabTable
					label="Adapters"
					headings={
						<>
							<TableHead>Adapter</TableHead>
							<TableHead className="text-right">Priority</TableHead>
							<TableHead className="text-right">Enabled</TableHead>
							<TableHead className="text-right">
								<span className="sr-only">Remove</span>
							</TableHead>
						</>
					}
				>
					{adapterRows.map((adapter) => (
						<AdapterRow
							key={adapter.id}
							adapter={adapter}
							appId={appId}
							canManage={canManage}
						/>
					))}
				</AppTabTable>
			)}
		</PageSection>
	);
}
