import { documentRoomDocKey } from "@tedix/api-contract/utils/workspace-room";
import { useCollabDoc } from "@/lib/use-collab-doc";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef } from "react";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { AppRuntimeRole } from "@tedix/api-contract/schemas/os-app-runtime";
import { useAppRuntimeDrafts } from "@/components/app-runtime-draft-store";
import { useAppRuntimeBridge } from "@/components/use-app-runtime-bridge";
import {
	readAnswer,
	usePassingFailures,
} from "@/components/use-passing-failures";
import { useAppRuntimeOutputRevisions } from "@/components/use-app-runtime-output-revisions";
import { appRuntimeContextFromManifest } from "@/lib/app-runtime-context";
import { usePresentationAppearance } from "@/lib/presentation-appearance";
import { workspaceOpenQueryOptions } from "@/lib/query-options/workspace-apps";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";

/** How often access is asked for again while an open file's reads fail. */
const RECHECK_MS = 5_000;

// The collaborator graph recomputes the role on every open. A viewer has
// no runtime grants.
function roleFromOpen(
	opened: { role: "use" | "build"; isOwner: boolean } | undefined,
	failed: boolean,
): AppRuntimeRole | null {
	if (failed) return "viewer";
	if (!opened) return null;
	return opened.isOwner ? "owner" : opened.role;
}

/**
 * One file opened by a person who was given it by name and cannot open its
 * workspace: what they may do, and the row that names the file.
 */
export type SharedFile = {
	role: "use" | "build";
	resource: OsWorkspaceResource;
};

export function useAppRuntimeHost({
	workspaceId,
	gadgetId,
	gadgetName,
	manifest,
	revision,
	revisionId,
	liveRevisionId,
	draftScopeId,
	callServer,
	sharedFile,
}: {
	workspaceId: string;
	gadgetId: string;
	gadgetName: string;
	manifest: OsGadgetManifest;
	revision: number;
	revisionId?: string;
	liveRevisionId?: string;
	draftScopeId?: string;
	callServer?: (method: string, args: JsonValue[]) => Promise<JsonValue>;
	sharedFile?: SharedFile;
}) {
	const resources = useQuery({
		...workspaceResourcesQueryOptions(workspaceId),
		enabled: !sharedFile,
	});
	const appDrafts = useAppRuntimeDrafts();
	const opened = useQuery({
		...workspaceOpenQueryOptions(workspaceId, gadgetId),
		enabled: !sharedFile,
	});
	const passing = usePassingFailures(`${workspaceId}:${gadgetId}`, [
		{ id: "opened", answer: readAnswer(opened) },
		{ id: "resources", answer: readAnswer(resources) },
	]);
	const role =
		sharedFile?.role ??
		roleFromOpen(opened.data, opened.isError && !passing.has("opened"));
	const appearance = usePresentationAppearance();
	const context = useMemo(
		() =>
			appRuntimeContextFromManifest(manifest, {
				workspaceId,
				gadget: { id: gadgetId, name: gadgetName, revision },
				role: role ?? "viewer",
				appearance,
			}),
		[appearance, gadgetId, gadgetName, manifest, revision, role, workspaceId],
	);
	const grantedSlots = useMemo(
		() => [...new Set(context.grants.map((grant) => grant.slot))].sort(),
		[context.grants],
	);
	// The workspace list is bounded. Older files can have a valid binding
	// outside that list, so resolve missing bindings by their exact slots.
	const missingSlots = useMemo(() => {
		if (sharedFile || !resources.data?.truncated) return [];
		const listed = new Set(
			resources.data.items.map((resource) => resource.slot),
		);
		return grantedSlots.filter((slot) => !listed.has(slot));
	}, [resources.data, grantedSlots, sharedFile]);
	const missingSlotResources = useQuery({
		...workspaceResourcesQueryOptions(
			workspaceId,
			missingSlots.length ? missingSlots : undefined,
		),
		enabled: role !== null && role !== "viewer" && missingSlots.length > 0,
	});
	const resourceRows = useMemo(() => {
		if (sharedFile) return [sharedFile.resource];
		const items = resources.data?.items;
		const additional = missingSlotResources.data?.items.filter(
			(resource) =>
				resource.slot !== null && missingSlots.includes(resource.slot),
		);
		return additional?.length ? [...(items ?? []), ...additional] : items;
	}, [
		resources.data?.items,
		missingSlotResources.data?.items,
		missingSlots,
		sharedFile,
	]);
	const boundOutputs = useMemo(
		() =>
			(resourceRows ?? []).filter(
				(resource) =>
					resource.workspaceId === workspaceId &&
					resource.status === "active" &&
					resource.providerId === "tedix" &&
					resource.resourceType === "output" &&
					context.grants.some(
						(grant) =>
							grant.slot === resource.slot &&
							grant.operations.includes("outputs.read"),
					),
			),
		[resourceRows, context.grants, workspaceId],
	);
	const {
		outputReads,
		passing: passingOutputs,
		outputRevisions,
		getKnownRevision,
		patchOutput,
		readOutputChanges,
	} = useAppRuntimeOutputRevisions(
		workspaceId,
		role,
		boundOutputs,
		sharedFile !== undefined,
	);
	// Ask again until there is an answer, and once more for everything when
	// there is: access may have changed meanwhile.
	const interrupted = passing.size + passingOutputs.size > 0;
	const recheck = useRef(() => {});
	recheck.current = () => {
		for (const read of [
			...(sharedFile ? [] : [opened, resources]),
			...outputReads,
		])
			void read.refetch({ cancelRefetch: false });
	};
	const wasInterrupted = useRef(false);
	useEffect(() => {
		if (!interrupted) {
			if (wasInterrupted.current) recheck.current();
			wasInterrupted.current = false;
			return;
		}
		wasInterrupted.current = true;
		const timer = setInterval(() => recheck.current(), RECHECK_MS);
		return () => clearInterval(timer);
	}, [interrupted]);
	const liveDocument =
		typeof context.settings.editor === "string" &&
		/^document-v(?:[3-9]|\d{2,})$/.test(context.settings.editor);
	const liveSlotIndex = boundOutputs.findIndex(
		(row) => row.slot === context.settings.slot,
	);
	const liveRead = outputReads[liveSlotIndex];
	const liveOutput = liveRead?.data?.output;
	const liveContent = liveRead?.data?.currentRevision.content;
	const outputId =
		liveDocument &&
		(liveRead?.isSuccess || passingOutputs.has(liveOutput?.id ?? "")) &&
		liveOutput?.workspaceId === workspaceId &&
		liveContent?.kind === "document" &&
		!liveContent.file &&
		(role === "build" || role === "owner") &&
		!draftScopeId
			? liveOutput.id
			: undefined;
	const frameId = useId();
	const liveChannelKey = liveDocument
		? frameId
		: sharedFile
			? undefined
			: workspaceId;
	const documentRoom = useCollabDoc({
		workspaceId,
		docKey: outputId ? documentRoomDocKey(outputId) : "",
		document: outputId ? { outputId, channelKey: frameId } : undefined,
		canonical: null,
		enabled: Boolean(outputId),
	});
	const onCall = useAppRuntimeBridge({
		context,
		callServer,
		operations: manifest.operations,
		appRevisionId:
			draftScopeId ?? (revisionId === liveRevisionId ? undefined : revisionId),
		drafts: appDrafts ?? undefined,
		patchOutput,
		readOutputChanges,
		resourceRows,
		grantedSlots,
		getKnownRevision,
		liveChannelKey,
		fileOnly: Boolean(sharedFile),
	});
	return {
		resources,
		resourcesUnavailable:
			!sharedFile && resources.isError && !passing.has("resources"),
		missingSlotResources,
		resourceRows,
		appDrafts,
		opened,
		role,
		context,
		boundOutputs,
		outputReads,
		passingOutputs,
		outputRevisions,
		liveChannelKey,
		fileParticipants: documentRoom.participants,
		onCall,
	};
}
