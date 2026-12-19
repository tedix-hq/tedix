import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";

/** One resource an app declares, joined to what the workspace attached for it. */
export type AppConnectionRow = {
	slot: string;
	label: string;
	operations: readonly string[];
	resource: OsWorkspaceResource | null;
	status: "connected" | "needs_connection" | "not_attached";
};

function slotLabel(slot: string): string {
	const words = slot.replace(/_+/g, " ").trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The app's declared resources (`resourceGrants`), each matched to the active
 * workspace resource filling the same slot. The app can reach only these, and
 * only with the listed operations.
 */
export function appConnectionRows(
	manifest: OsGadgetManifest | null | undefined,
	resources: readonly OsWorkspaceResource[],
): AppConnectionRow[] {
	return (manifest?.resourceGrants ?? []).map((grant) => {
		const resource =
			resources.find(
				(candidate) =>
					candidate.slot === grant.slot && candidate.status === "active",
			) ?? null;
		return {
			slot: grant.slot,
			label: resource?.name ?? slotLabel(grant.slot),
			operations: grant.operations,
			resource,
			status: !resource
				? "not_attached"
				: !resource.availability || resource.availability.status === "available"
					? "connected"
					: "needs_connection",
		};
	});
}
