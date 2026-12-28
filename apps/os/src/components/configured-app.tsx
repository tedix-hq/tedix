import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { type ComponentProps, lazy, type ReactNode, Suspense } from "react";
import type { ComputersNavigation } from "@/components/computers-app";
import { Page } from "@/components/kumo/page";
import { LoadingArea } from "@/components/loading-area";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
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
	pageWidth,
	computers,
	usageNavigation,
	plannedWork,
}: {
	lookup: AppLookup;
	fallback: OsGadgetManifest;
	failureTitle: string;
	pageWidth?: ComponentProps<typeof Page>["width"];
	computers?: ComputersNavigation;
	usageNavigation?: ComponentProps<
		typeof WorkspaceAppRenderer
	>["usageNavigation"];
	plannedWork?: ComponentProps<typeof WorkspaceAppRenderer>["plannedWork"];
}) {
	const { installed, complete, pending, retry } = lookup;
	const manifest = installed?.manifest ?? (complete ? fallback : undefined);
	const render = (
		source: OsGadgetManifest,
		width?: ComponentProps<typeof Page>["width"],
	) => (
		<WorkspaceAppRenderer
			key={installed?.gadget.id ?? fallback.entry}
			manifest={source}
			workspaceId={installed?.gadget.workspaceId}
			pageWidth={width}
			computers={computers}
			usageNavigation={usageNavigation}
			plannedWork={plannedWork}
		/>
	);
	const frame = (content: ReactNode) =>
		pageWidth ? <Page width={pageWidth}>{content}</Page> : content;
	if (installed?.revision.manifest.entry === APP_RUNTIME_ENTRY)
		return frame(
			<Suspense fallback={<LoadingArea />}>
				<AppRuntime
					key={installed.revision.id}
					workspaceId={installed.gadget.workspaceId}
					gadget={installed.gadget}
					revision={installed.revision}
					renderWork={render}
					layout="content"
				/>
			</Suspense>,
		);
	if (manifest) return render(manifest, pageWidth);
	return frame(
		pending ? (
			pageWidth ? (
				<WorkListSkeleton />
			) : (
				<LoadingArea />
			)
		) : (
			<WorkReadFailure title={failureTitle} onRetry={retry} />
		),
	);
}
