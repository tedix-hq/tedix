import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import type { OsGadgetRow } from "@tedix/db/schema/os-workspaces";
import { createError, ErrorCodes } from "../rpc/orpc";
import type { queryDb } from "../rpc/routers/workspace-request-context";
import {
	editorIdentity,
	isOutputEditorKind,
	type OutputEditorKind,
} from "./os-output-editor-manifest";
import { linkWorkspaceOutputEditor } from "./workspace-resource-storage";

/** The id of the editor gadget installed for one output in one workspace. */
export function outputEditorGadgetId(scope: {
	organizationId: string;
	workspaceId: string;
	outputId: string;
	kind: OutputEditorKind;
}) {
	return editorIdentity(
		scope.organizationId,
		scope.kind,
		`app:${scope.workspaceId}:${scope.outputId}`,
	);
}

/**
 * Identify the per-output editor an output resource opens in. An app bound
 * to the output has a different gadget ID.
 */
export async function boundOutputEditor(resource: {
	organizationId: string;
	workspaceId: string;
	resourceType: string;
	providerResourceId: string;
	metadata: string;
}): Promise<{ gadgetId: string; kind: OutputEditorKind } | null> {
	if (resource.resourceType !== "output") return null;
	const gadgetId = linkedGadgetId(resource.metadata);
	const kind = metadataField(resource.metadata, "kind");
	if (!gadgetId || !kind || !isOutputEditorKind(kind)) return null;
	const expected = await outputEditorGadgetId({
		organizationId: resource.organizationId,
		workspaceId: resource.workspaceId,
		outputId: resource.providerResourceId,
		kind,
	});
	return expected === gadgetId ? { gadgetId, kind } : null;
}

export async function bindInstalledOutputEditor(
	db: ReturnType<typeof queryDb>,
	gadget: Pick<OsGadgetRow, "id" | "currentRevisionId">,
	binding?: Omit<
		Parameters<typeof linkWorkspaceOutputEditor>[1],
		"gadgetId" | "expectedGadgetRevisionId" | "now"
	>,
): Promise<void> {
	if (!gadget.currentRevisionId)
		throw createError(
			ErrorCodes.CONFLICT,
			"The editor revision is unavailable",
		);
	if (
		binding &&
		!(await linkWorkspaceOutputEditor(db, {
			...binding,
			gadgetId: gadget.id,
			expectedGadgetRevisionId: gadget.currentRevisionId,
			now: new Date().toISOString(),
		}))
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"The output binding changed. Reload before opening its editor.",
		);
}

export async function findOutputEditorBinding(
	db: ReturnType<typeof queryDb>,
	gadget: Pick<OsGadgetRow, "id" | "organizationId" | "workspaceId">,
	slot: string,
) {
	const resources = await listOsWorkspaceResources(db, {
		organizationId: gadget.organizationId,
		workspaceId: gadget.workspaceId,
		status: "active",
		limit: 500,
	});
	return resources.find(
		(resource) =>
			resource.providerId === "tedix" &&
			resource.resourceType === "output" &&
			(resource.slot === slot ||
				linkedGadgetId(resource.metadata) === gadget.id),
	);
}

export function linkedGadgetId(metadata: string): string | null {
	return metadataField(metadata, "gadgetId");
}

function metadataField(metadata: string, field: string): string | null {
	try {
		const parsed: unknown = JSON.parse(metadata);
		if (parsed && typeof parsed === "object" && field in parsed) {
			const value: unknown = (parsed as Record<string, unknown>)[field];
			return typeof value === "string" && value ? value : null;
		}
	} catch {
		// Unreadable metadata links nothing.
	}
	return null;
}
