import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { AppRuntimeRole } from "@tedix/api-contract/schemas/os-app-runtime";
import { useAppRuntimeDrafts } from "@/components/app-runtime-draft-store";
import { useAppRuntimeBridge } from "@/components/use-app-runtime-bridge";
import { useAppRuntimeOutputRevisions } from "@/components/use-app-runtime-output-revisions";
import { appRuntimeContextFromManifest } from "@/lib/app-runtime-context";
import { usePresentationAppearance } from "@/lib/presentation-appearance";
import { workspaceOpenQueryOptions } from "@/lib/query-options/workspace-apps";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";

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
}) {
	const resources = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const appDrafts = useAppRuntimeDrafts();
	const opened = useQuery(workspaceOpenQueryOptions(workspaceId, gadgetId));
	const role = roleFromOpen(opened.data, opened.isError);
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
		if (!resources.data?.truncated) return [];
		const listed = new Set(
			resources.data.items.map((resource) => resource.slot),
		);
		return grantedSlots.filter((slot) => !listed.has(slot));
	}, [resources.data, grantedSlots]);
	const missingSlotResources = useQuery({
		...workspaceResourcesQueryOptions(
			workspaceId,
			missingSlots.length ? missingSlots : undefined,
		),
		enabled: role !== null && role !== "viewer" && missingSlots.length > 0,
	});
	const resourceRows = useMemo(() => {
		const items = resources.data?.items;
		const additional = missingSlotResources.data?.items.filter(
			(resource) =>
				resource.slot !== null && missingSlots.includes(resource.slot),
		);
		return additional?.length ? [...(items ?? []), ...additional] : items;
	}, [resources.data?.items, missingSlotResources.data?.items, missingSlots]);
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
		outputRevisions,
		getKnownRevision,
		patchOutput,
		readOutputChanges,
	} = useAppRuntimeOutputRevisions(workspaceId, role, boundOutputs);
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
	});
	return {
		resources,
		missingSlotResources,
		resourceRows,
		appDrafts,
		opened,
		role,
		context,
		boundOutputs,
		outputReads,
		outputRevisions,
		onCall,
	};
}
