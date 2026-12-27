import { Badge } from "@/components/kumo/badge";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { TableCell, TableRow } from "@/components/kumo/table";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { AdapterBoundSecrets } from "./app-adapter-secret-usage";
import { AdapterSecretsDialog } from "./app-adapter-secret-bindings";
import {
	AdapterPriorityControl,
	AdapterRemoveButton,
} from "./app-adapter-actions";
import { useToggleAdapterMutation } from "./app-tools-hooks";
import type { AdapterRowData } from "./app-tools-shared";

export function AdapterRow({
	adapter,
	appId,
	canManage,
}: {
	adapter: AdapterRowData;
	appId: string;
	canManage: boolean;
}) {
	const isEnabled = adapter.enabled !== false;
	const adapterLabel = adapter.displayName || adapter.name;
	const toggleMutation = useToggleAdapterMutation(appId, adapter, adapterLabel);

	return (
		<TableRow>
			<TableCell className="whitespace-normal max-sm:flex-col!">
				<div className="flex min-w-0 items-center gap-3">
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
						<Text
							as="span"
							role="body"
							weight="medium"
							className="min-w-0 max-w-full truncate"
						>
							{adapterLabel}
						</Text>
						<Badge variant="outline" className="max-w-full truncate">
							{adapter.adapterType}
						</Badge>
						{adapter.priority != null && adapter.priority > 0 && (
							<Badge variant="outline" className="px-1 py-0">
								P{adapter.priority}
							</Badge>
						)}
					</div>
				</div>
				<AdapterBoundSecrets adapterId={adapter.id} />
				<div className="mt-2">
					<AdapterSecretsDialog
						appId={appId}
						adapterId={adapter.id}
						adapterType={adapter.adapterType}
						adapterLabel={adapterLabel}
						canManage={canManage}
					/>
				</div>
			</TableCell>
			<TableCell label="Priority" className="text-right sm:w-48">
				<AdapterPriorityControl
					appId={appId}
					adapterId={adapter.id}
					adapterLabel={adapterLabel}
					canManage={canManage}
					priority={adapter.priority}
				/>
			</TableCell>
			<TableCell label="Enabled" className="text-right sm:w-16">
				<Switch
					className="shrink-0"
					aria-label={`${isEnabled ? "Disable" : "Enable"} ${adapterLabel}`}
					checked={isEnabled}
					onCheckedChange={(checked) => toggleMutation.mutate(checked)}
					disabled={!canManage || toggleMutation.isPending}
					title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
				/>
			</TableCell>
			<TableCell className="text-right sm:w-28">
				<AdapterRemoveButton
					appId={appId}
					adapterId={adapter.id}
					adapterLabel={adapterLabel}
					canManage={canManage}
				/>
			</TableCell>
		</TableRow>
	);
}
