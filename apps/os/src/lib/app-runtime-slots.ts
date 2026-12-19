import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";

/** A resource slot that names an Output the app may read: `providerId` tedix, `resourceType` output. */
export const APP_RUNTIME_OUTPUT_RESOURCE = {
	providerId: "tedix",
	resourceType: "output",
} as const;

/** Resolve a granted slot to the Output it is bound to in this workspace. */
export function outputIdForSlot(
	resources: readonly OsWorkspaceResource[],
	slot: string,
): string | null {
	const resource = resources.find(
		(candidate) =>
			candidate.slot === slot &&
			candidate.status === "active" &&
			candidate.providerId === APP_RUNTIME_OUTPUT_RESOURCE.providerId &&
			candidate.resourceType === APP_RUNTIME_OUTPUT_RESOURCE.resourceType,
	);
	return resource?.providerResourceId ?? null;
}

/**
 * The file a slot names for this host: its id from the workspace's resource
 * rows, or an empty id where the server resolves the slot itself.
 */
export async function slotOutputId(
	deps: AppRuntimeHostDeps,
	slot: string,
): Promise<string | null> {
	if (deps.serverResolvesSlots) return "";
	return boundOutputId(deps, slot);
}

/** The file a slot names in this workspace's resource rows, read again once if they do not name it. */
export async function boundOutputId(
	deps: AppRuntimeHostDeps,
	slot: string,
): Promise<string | null> {
	const find = (rows: readonly OsWorkspaceResource[]) =>
		outputIdForSlot(
			rows.filter((row) => row.workspaceId === deps.context.workspaceId),
			slot,
		);
	const found = find(deps.resources);
	if (found || !deps.refreshResources) return found;
	return find(await deps.refreshResources());
}
