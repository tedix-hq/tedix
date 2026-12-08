import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-workspaces";
import { lazy, Suspense } from "react";
import type { ComputersNavigation } from "@/components/computers-app";
import { LoadingArea } from "@/components/loading-area";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import type { WorkApp } from "@/lib/use-work-apps";

const AppRuntime = lazy(() =>
	import("./app-runtime-panel").then((m) => ({ default: m.AppRuntimePreview })),
);

/** Where OS navigation found the organization's app for one place. */
export type AppLookup = {
	installed?: WorkApp;
	/** The read finished and is complete, so a missing app means none is installed. */
	complete: boolean;
	pending: boolean;
	retry: () => void;
};

/**
 * An app an organization can change, shown where OS navigation places it:
 * the organization's installed app when it has one, otherwise the built-in
 * app with default settings.
 */
export function ConfiguredApp({
	lookup,
	fallback,
	failureTitle,
	computers,
}: {
	lookup: AppLookup;
	fallback: OsGadgetManifest;
	failureTitle: string;
	computers?: ComputersNavigation;
}) {
	const { installed, complete, pending, retry } = lookup;
	const manifest = installed?.manifest ?? (complete ? fallback : undefined);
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
