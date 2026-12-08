import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-workspaces";
import { lazy, Suspense } from "react";
import type { ComputersNavigation } from "@/components/computers-app";
import { LoadingArea } from "@/components/loading-area";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { useWorkApps } from "@/lib/use-work-apps";

const AppRuntime = lazy(() =>
	import("./app-runtime-panel").then((m) => ({ default: m.AppRuntimePreview })),
);

export type InstalledNavigationApp = ReturnType<
	typeof useWorkApps
>["apps"][number];

/**
 * An app an organization can change, shown where OS navigation places it:
 * the organization's installed app when it has one, otherwise the built-in
 * app with default settings.
 */
export function ConfiguredApp({
	select,
	fallback,
	failureTitle,
	computers,
}: {
	select: (app: InstalledNavigationApp) => boolean;
	fallback: OsGadgetManifest;
	failureTitle: string;
	computers?: ComputersNavigation;
}) {
	const { apps, pending, failed, truncated, retry } = useWorkApps();
	const installed = apps.find(select);
	const manifest =
		installed?.manifest ??
		(!pending && !failed && !truncated ? fallback : undefined);
	const render = (source: OsGadgetManifest) => (
		<WorkspaceAppRenderer
			key={installed?.gadget.id ?? fallback.entry}
			manifest={source}
			workspaceId={installed?.gadget.workspaceId}
			computers={computers}
		/>
	);
	if (installed?.revision.manifest.entry === APP_RUNTIME_ENTRY)
		return (
			<Suspense fallback={<LoadingArea />}>
				<AppRuntime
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
	return <WorkReadFailure title={failureTitle} onRetry={retry} />;
}
