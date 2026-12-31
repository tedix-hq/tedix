import { CallNotApplied } from "./call-failure";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { AppRuntimeFilesSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import { listOsAppRevisionNotes } from "@tedix/db/queries/os-workspaces/collaboration";
import {
	countOsAppDraftsFromElsewhere,
	getOsAppEditDraft,
} from "@tedix/db/queries/os-workspaces/collaboration-app-edit";
import {
	getOsGadget,
	listOsGadgets,
} from "@tedix/db/queries/os-workspaces/gadgets";
import {
	getOsGadgetCode,
	getOsGadgetRevision,
	listOsGadgetRevisions,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import type { DbQueryClient } from "@tedix/db/query-client";
import { z } from "zod";
import type { AppCode, AppVersion } from "./data-port";

interface AppQueryHost {
	deps: {
		core: DbQueryClient;
		organizationId: string;
		workspaceId: string;
		conversationId?: string;
	};
	scope: { organizationId: string; workspaceId: string };
}

export async function listApps(
	host: AppQueryHost,
	options?: { status?: "active" | "archived" },
) {
	const rows = await listOsGadgets(host.deps.core, host.deps.organizationId, {
		workspaceId: host.deps.workspaceId,
		status: options?.status === "archived" ? "archived" : "active",
	});
	return rows.map((row) => ({
		id: row.id,
		name: row.name,
		description: row.description,
		status: row.status,
		updatedAt: row.updatedAt,
	}));
}

export async function activeGadget(host: AppQueryHost, appId: string) {
	const app = await getOsGadget(host.deps.core, {
		organizationId: host.deps.organizationId,
		gadgetId: appId,
	});
	if (
		!app ||
		app.workspaceId !== host.deps.workspaceId ||
		app.status !== "active"
	)
		throw new CallNotApplied("App not found in this workspace");
	return app;
}

export async function getAppAccess(
	host: AppQueryHost,
	input: { appId: string },
) {
	const { appId } = z
		.object({ appId: z.string().min(1) })
		.strict()
		.parse(input);
	const app = await activeGadget(host, appId);
	if (!app.currentRevisionId)
		throw new CallNotApplied("App has no saved version");
	const revision = await getOsGadgetRevision(host.deps.core, {
		organizationId: host.deps.organizationId,
		revisionId: app.currentRevisionId,
	});
	if (!revision || revision.gadgetId !== app.id)
		throw new CallNotApplied("App version not found");
	const manifest = OsGadgetManifestSchema.parse(JSON.parse(revision.manifest));
	return manifest.resourceGrants ?? [];
}

export async function listAppVersions(
	host: AppQueryHost,
	input: { appId: string },
): Promise<AppVersion[]> {
	const { appId } = z
		.object({ appId: z.string().min(1) })
		.strict()
		.parse(input);
	const app = await activeGadget(host, appId);
	const rows = await listOsGadgetRevisions(
		host.deps.core,
		{ organizationId: host.deps.organizationId, gadgetId: app.id },
		{ limit: 50 },
	);
	const notes = await listOsAppRevisionNotes(host.deps.core, {
		organizationId: host.deps.organizationId,
		gadgetId: app.id,
		revisions: rows,
	});
	return rows.map((row) => ({
		revision: row.revision,
		revisionId: row.id,
		note: notes.get(row.id) ?? null,
		current: row.id === app.currentRevisionId,
		savedAt: row.createdAt,
		savedBy:
			row.createdByKind === "user"
				? "person"
				: row.createdByKind === "service"
					? "automation"
					: "agent",
	}));
}

export async function getAppCode(
	host: AppQueryHost,
	input: {
		appId: string;
		revisionId?: string;
	},
): Promise<AppCode> {
	const parsed = z
		.object({
			appId: z.string().min(1),
			revisionId: z.string().min(1).optional(),
		})
		.strict()
		.parse(input);
	const app = await activeGadget(host, parsed.appId);

	const pending =
		!parsed.revisionId && host.deps.conversationId
			? await getOsAppEditDraft(host.deps.core, {
					...host.scope,
					gadgetId: app.id,
					sourceKind: "chat",
					sourceId: host.deps.conversationId,
				})
			: undefined;
	const revisionId =
		parsed.revisionId ?? pending?.baseRevisionId ?? app.currentRevisionId;
	if (!revisionId) throw new CallNotApplied("App has no revision");
	const params = { organizationId: host.deps.organizationId, revisionId };
	const revision = await getOsGadgetRevision(host.deps.core, params);
	if (!revision || revision.gadgetId !== app.id)
		throw new CallNotApplied("App revision not found");
	const manifest = OsGadgetManifestSchema.parse(JSON.parse(revision.manifest));
	if (!isAppRuntimeManifest(manifest))
		throw new CallNotApplied("This app has no editable runtime source");
	const code = await getOsGadgetCode(host.deps.core, params);
	if (!code || code.gadgetId !== app.id)
		throw new CallNotApplied("App source not found");
	const draft = pending
		? OsAppDraftContentSchema.parse(JSON.parse(pending.content))
		: undefined;
	const otherDraftCount = !parsed.revisionId
		? await countOsAppDraftsFromElsewhere(host.deps.core, {
				...host.scope,
				gadgetId: app.id,
				conversationId: host.deps.conversationId,
			})
		: undefined;
	return {
		id: app.id,
		name: app.name,
		revision: revision.revision,
		revisionId,
		manifest: draft?.manifest ?? manifest,
		files: draft?.files ?? AppRuntimeFilesSchema.parse(JSON.parse(code.files)),
		...(otherDraftCount !== undefined ? { otherDraftCount } : {}),
		...(pending ? { proposalId: pending.id, sequence: pending.sequence } : {}),
	};
}
