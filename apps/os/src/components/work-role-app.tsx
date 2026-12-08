import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-workspaces";
import { lazy, Suspense } from "react";
import { LoadingArea } from "@/components/loading-area";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { defaultWorkApps, useWorkApps } from "@/lib/use-work-apps";
import "./feed-deck.css";

const WorkRuntime = lazy(() =>
	import("./app-runtime-panel").then((m) => ({ default: m.AppRuntimePreview })),
);

/**
 * The organization's Decisions or Activity app inside a Work tab. Both are
 * workspace apps an organization can change; without an installed one the
 * built-in app with its default settings is shown.
 */
export function WorkRoleApp({ role }: { role: "deck" | "feed" }) {
	const { apps, pending, failed, truncated, retry } = useWorkApps();
	const installed = apps.find((app) => app.role === role);
	const manifest =
		installed?.manifest ??
		(!pending && !failed && !truncated ? defaultWorkApps[role] : undefined);
	const render = (source: OsGadgetManifest) => (
		<WorkspaceAppRenderer
			key={installed?.gadget.id ?? role}
			manifest={source}
			workspaceId={installed?.gadget.workspaceId}
		/>
	);
	if (installed?.revision.manifest.entry === APP_RUNTIME_ENTRY)
		return (
			<Suspense fallback={<LoadingArea />}>
				<WorkRuntime
					key={installed.revision.id}
					workspaceId={installed.gadget.workspaceId}
					gadget={installed.gadget}
					revision={installed.revision}
					renderWork={render}
					layout="content"
				/>
			</Suspense>
		);
	if (manifest) return render(manifest);
	if (pending) return <LoadingArea />;
	return (
		<WorkReadFailure
			title={role === "deck" ? "Decisions unavailable" : "Updates unavailable"}
			onRetry={retry}
		/>
	);
}
