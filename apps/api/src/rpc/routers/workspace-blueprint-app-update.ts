import { parseStoredOsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import {
	getOsBlueprint,
	getOsBlueprintRevision,
} from "@tedix/db/queries/os-workspaces/blueprints";
import { loadAppRuntimeRevision } from "../../services/os-app-runtime-code";
import { mergeBlueprintApp } from "../../services/os-blueprint-upgrade";
import type { BaseContext } from "../orpc";
import { hasRequiredScope } from "../orpc-authorization";
import { appDraftRole } from "./workspace-collaboration-guards";
import { requireGadget, requireWorkspace } from "./workspace-guards";
import { queryDb } from "./workspace-request-context";

export async function resolveBlueprintAppUpdate(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string },
) {
	if (!hasRequiredScope(context, "apps:write")) return null;
	const [workspace, gadget] = await Promise.all([
		requireWorkspace(context, input.workspaceId),
		requireGadget(context, input.workspaceId, input.gadgetId),
	]);
	if (
		!workspace.sourceBlueprintId ||
		!gadget.sourceBlueprintRevisionId ||
		!gadget.currentRevisionId ||
		gadget.status !== "active"
	)
		return null;
	if ((await appDraftRole(context, workspace.id)) !== "build") return null;

	const organizationId = workspace.organizationId;
	const db = queryDb(context);
	const blueprint = await getOsBlueprint(db, {
		organizationId,
		blueprintId: workspace.sourceBlueprintId,
	});
	if (!blueprint?.currentRevisionId || blueprint.status !== "published")
		return null;
	const [installed, release] = await Promise.all([
		getOsBlueprintRevision(db, {
			organizationId,
			revisionId: gadget.sourceBlueprintRevisionId,
		}),
		getOsBlueprintRevision(db, {
			organizationId,
			revisionId: blueprint.currentRevisionId,
		}),
	]);
	if (
		!release?.publishedAt ||
		release.blueprintId !== blueprint.id ||
		release.id === gadget.sourceBlueprintRevisionId ||
		(installed && installed.blueprintId !== blueprint.id) ||
		release.revision <=
			(installed?.revision ?? workspace.sourceBlueprintRevisionNumber ?? 0)
	)
		return null;

	const next = parseStoredOsBlueprintDefinition(
		release.definition,
	).gadgets.find((app) => app.name === gadget.name);
	if (!next?.files) return null;
	const current = await loadAppRuntimeRevision(
		db,
		{ organizationId, gadgetId: gadget.id },
		gadget.currentRevisionId,
	);
	const base =
		installed &&
		parseStoredOsBlueprintDefinition(installed.definition).gadgets.find(
			(app) => app.name === gadget.name,
		);
	const target = {
		releaseId: release.id,
		appRevisionId: gadget.currentRevisionId,
	};
	const replacement = { manifest: next.manifest, files: next.files };
	if (!base?.files) return { target, replacement, merge: null, organizationId };
	const merge = mergeBlueprintApp(
		{ manifest: base.manifest, files: base.files },
		current,
		replacement,
	);
	return merge.changed ? { target, replacement, merge, organizationId } : null;
}
