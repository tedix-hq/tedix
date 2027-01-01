import { reportFileArrived } from "@/lib/after-file-arrived";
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
import { useEffect, useMemo, useState, type ReactNode } from "react";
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

/** The built-in Doc, Sheet and Slides editors read their file through the host. */
const isFileEditor = (revision: OsGadgetRevision) =>
	revision.manifest.operations?.some((operation) =>
		["readDocument", "readSheet", "readPresentation"].includes(operation.name),
	) ?? false;

const inFrame = () => document.activeElement instanceof HTMLIFrameElement;

/**
 * The version to run. A release upgrades the editor of a file while people
 * have it open; replacing it then would take the caret away and lose what
 * they type next. Once someone has clicked into an editor it stays, and the
 * new one is used when the file is next opened. Other apps show a new version
 * at once.
 */
function useRunningRevision(latest: OsGadgetRevision): OsGadgetRevision {
	const [running, setRunning] = useState(latest);
	const [used, setUsed] = useState(inFrame);
	useEffect(() => {
		// The page hears nothing from inside a frame, only that focus went there.
		const onBlur = () => inFrame() && setUsed(true);
		window.addEventListener("blur", onBlur);
		return () => window.removeEventListener("blur", onBlur);
	}, []);
	const stays =
		(used || inFrame()) &&
		running.gadgetId === latest.gadgetId &&
		isFileEditor(running) &&
		isFileEditor(latest) &&
		appRuntimeSettings(running.manifest).slot ===
			appRuntimeSettings(latest.manifest).slot;
	if (stays || running.id === latest.id) return running;
	setRunning(latest);
	return latest;
}

/**
 * A runtime app in the workspace panel: loads the current revision's files
 * and the workspace's resource bindings, then runs `client.js` in the sandbox
 * with this signed-in person's role. Reads the app asks for go through the
 * host module, which applies the shared role matrix and the manifest grants.
 */
export function AppRuntimePreview({
	workspaceId,
	gadget,
	revision: latest,
	passage,
	layout = "fill",
	translation,
	colorMode,
	renderWork,
}: {
	workspaceId: string;
	gadget: OsGadget;
	revision: OsGadgetRevision;
	passage?: string;
	layout?: "content" | "fill";
	translation?: AppRuntimeTranslationChannel;
	colorMode?: OsThemeMode;
	renderWork?: (manifest: OsGadgetManifest) => ReactNode;
}) {
	const revision = useRunningRevision(latest);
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
	// Only apps with their own server methods gain from an early session.
	const callsServer =
		!isFileEditor(revision) && revision.manifest.operations?.length
			? callServer
			: null;
	useEffect(() => callsServer?.prime(), [callsServer]);
	const waitsForEditor =
		appRuntimeSettings(revision.manifest).readySignal === true;
	useEffect(() => {
		// Ready-signaling editors release secondary loading from the frame.
		if (!code.isPending && !waitsForEditor) reportFileArrived();
	}, [code.isPending, waitsForEditor]);
	useGadgetResult(
		!code.isPending && !code.data?.code && !renderWork ? "load" : null,
	);
	if (code.isPending)
		return waitsForEditor ? (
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
			// An editor that stayed open keeps the live app's drafts, so the next
			// one finds them.
			liveRevisionId={
				revision === latest
					? (gadget.currentRevisionId ?? undefined)
					: revision.id
			}
			exportFormats={
				AppRuntimeConfigSchema.shape.exports.safeParse(
					revision.manifest.config?.exports,
				).data
			}
			files={code.data.code.files}
			renderWork={renderWork}
			passage={passage}
			callServer={callServer}
			layout={layout}
			translation={translation}
			colorMode={colorMode}
		/>
	);
}
