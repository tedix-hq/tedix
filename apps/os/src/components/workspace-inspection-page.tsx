import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import { KumoTabs } from "@/components/kumo/tabs";
import { workspaceInspectionQuery } from "@/lib/os-query-options";
import { InspectedActivity } from "./inspected-activity";
import { InspectedApps } from "./inspected-apps";
import { InspectedChat } from "./inspected-chat";
import { InspectedFiles } from "./inspected-files";
import { inspectedWorkspaceName } from "./inspected-workspace-name";

type InspectionTab = "files" | "apps" | "chat" | "activity";

/** One workspace, read-only, while the admin's recorded inspection lasts. */
export function WorkspaceInspectionPage({
	workspaceId,
}: {
	workspaceId: string;
}) {
	const inspection = workspaceInspectionQuery(workspaceId);
	const [tab, setTab] = useState<InspectionTab>("files");
	const workspace = useQuery(
		inspection.osWorkspaces.workspaces.get.queryOptions({
			input: { workspaceId },
			retry: false,
		}),
	);
	return (
		<DetailLayout
			back={
				<>
					<PageBack render={<Link href="/admin/workspaces" />}>
						Back to workspaces
					</PageBack>
					<Alert variant="info" data-workspace-inspection-banner>
						<AlertTitle>
							Inspecting read-only. Your visit is recorded.
						</AlertTitle>
						<AlertDescription>
							You cannot change anything or send messages here. The inspection
							ends one hour after you started it.
						</AlertDescription>
					</Alert>
				</>
			}
			title={workspace.data && inspectedWorkspaceName(workspace.data.workspace)}
			isPending={workspace.isPending}
			error={
				workspace.isError ? (
					<LoadError
						title="This workspace cannot be inspected now"
						help="If your inspection ended, go back to Workspaces and start it again."
						error={workspace.error}
						onRetry={() => void workspace.refetch()}
						retrying={workspace.isFetching}
					/>
				) : null
			}
			tabs={
				workspace.isSuccess ? (
					<KumoTabs
						aria-label="Show"
						value={tab}
						onValueChange={(value) => setTab(value as InspectionTab)}
						tabs={[
							{ value: "files", label: "Files" },
							{ value: "apps", label: "Apps" },
							{ value: "chat", label: "Chat" },
							{ value: "activity", label: "Activity" },
						]}
					/>
				) : null
			}
		>
			{workspace.isSuccess &&
				(tab === "files" ? (
					<InspectedFiles workspaceId={workspaceId} />
				) : tab === "apps" ? (
					<InspectedApps workspaceId={workspaceId} />
				) : tab === "chat" ? (
					<InspectedChat workspaceId={workspaceId} />
				) : (
					<InspectedActivity workspaceId={workspaceId} />
				))}
		</DetailLayout>
	);
}
