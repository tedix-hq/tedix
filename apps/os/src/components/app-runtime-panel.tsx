import { useGadgetResult } from "./use-gadget-timing";
import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { AppRuntimeConfigSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import type {
	OsGadget,
	OsGadgetManifest,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, type ReactNode } from "react";
import { AppLoading, EditorOpening } from "@/components/app-loading";
import { AppRuntimeSandbox } from "@/components/app-runtime-sandbox";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { osApi, osAppRuntimeCall } from "@/lib/api";
import { appRuntimeSettings } from "@/lib/app-runtime-context";
import { createAppRuntimeServerCall } from "@/lib/app-runtime-session";
import type { AppRuntimeTranslationChannel } from "@/lib/app-runtime-translation";
import {
	appRuntimeCodeQueryOptions,
	workspaceOpenQueryOptions,
} from "@/lib/query-options/workspace-apps";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import type { OsThemeMode } from "@/lib/theme";
import { OS_COPY } from "@/shared/os-copy";

/**
 * A runtime app in the workspace panel: loads the current revision's files
 * and the workspace's resource bindings, then runs `client.js` in the sandbox
 * with this signed-in person's role. Reads the app asks for go through the
 * host module, which applies the shared role matrix and the manifest grants.
 */
export function AppRuntimePreview({
	workspaceId,
	gadget,
	revision,
	layout = "fill",
	translation,
	colorMode,
	renderWork,
}: {
	workspaceId: string;
	gadget: OsGadget;
	revision: OsGadgetRevision;
	layout?: "content" | "fill";
	translation?: AppRuntimeTranslationChannel;
	colorMode?: OsThemeMode;
	renderWork?: (manifest: OsGadgetManifest) => ReactNode;
}) {
	const code = useQuery(
		appRuntimeCodeQueryOptions(workspaceId, gadget.id, revision.id),
	);
	// The sandbox needs these as soon as the code arrives; ask for all of them
	// at once instead of one after the other.
	useQuery(workspaceResourcesQueryOptions(workspaceId));
	useQuery(workspaceOpenQueryOptions(workspaceId, gadget.id));
	const callServer = useMemo(
		() =>
			createAppRuntimeServerCall(
				{ open: osApi.osAppRuntime.open, call: osAppRuntimeCall },
				{
					workspaceId,
					gadgetId: gadget.id,
					revisionId: revision.id,
				},
			),
		[workspaceId, gadget.id, revision.id],
	);
	// The built-in editors read their file through the host, so only apps with
	// their own server methods gain from an early session.
	const readsFileThroughHost = revision.manifest.operations?.some((operation) =>
		["readDocument", "readSheet", "readPresentation"].includes(operation.name),
	);
	const callsServer =
		!readsFileThroughHost && revision.manifest.operations?.length
			? callServer
			: null;
	useEffect(() => callsServer?.prime(), [callsServer]);
	useGadgetResult(
		!code.isPending && !code.data?.code && !renderWork ? "load" : null,
	);
	if (code.isPending)
		return appRuntimeSettings(revision.manifest).readySignal === true ? (
			<EditorOpening workspaceId={workspaceId} colorMode={colorMode} />
		) : (
			<AppLoading />
		);
	const workRole = workViewRole(revision.manifest);
	if (workRole === "feed" && code.isError && !code.data?.code)
		return (
			<LoadError
				title={OS_COPY.feed.timeline.updatesFailed}
				help={null}
				onRetry={() => code.refetch()}
				retrying={code.isFetching}
			/>
		);
	if (!code.data?.code && renderWork && workRole)
		return <>{renderWork(workSourceManifest(revision.manifest))}</>;
	if (code.isError && !code.data)
		return (
			<Alert variant="warning">
				<AlertTitle>Couldn’t load {gadget.name}</AlertTitle>
				<Button variant="outline" onClick={() => void code.refetch()}>
					Try again
				</Button>
			</Alert>
		);
	if (!code.data?.code)
		return (
			<Alert variant="warning">
				<AlertTitle>{gadget.name} has no code yet</AlertTitle>
				<AlertDescription>
					Ask the app owner to publish a version that includes the app files.
				</AlertDescription>
			</Alert>
		);
	return (
		<AppRuntimeSandbox
			key={revision.id}
			workspaceId={workspaceId}
			gadget={gadget}
			manifest={revision.manifest}
			revision={revision.revision}
			revisionId={revision.id}
			liveRevisionId={gadget.currentRevisionId ?? undefined}
			exportFormats={
				AppRuntimeConfigSchema.shape.exports.safeParse(
					revision.manifest.config?.exports,
				).data
			}
			files={code.data.code.files}
			renderWork={renderWork}
			callServer={callServer}
			layout={layout}
			translation={translation}
			colorMode={colorMode}
		/>
	);
}
