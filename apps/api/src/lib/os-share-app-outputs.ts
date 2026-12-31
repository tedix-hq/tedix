import { ORPCError } from "@orpc/server";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputContentPatchSchema } from "@tedix/api-contract/schemas/os-output-patch";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { loadAppRuntimeRevision } from "../services/os-app-runtime-code";
import { readOutputAsset } from "../services/os-output-assets";
import {
	EMPTY_OUTPUT_ACCESS_ENVELOPE,
	osOutputChangesSince,
	saveOsOutputPatch,
} from "../services/os-output-patch";
import { readFullOutputRevision } from "../services/workspace-output-revisions";
import { field, noStoreJson, notFound } from "./os-share-app-http";
import {
	type GuestAppScope,
	GUEST_ROLE,
	resolveGuestAppScope,
	SHARE_SESSION_PRINCIPAL_KIND,
} from "./os-share-app-scope";
import {
	guestAppGrants,
	guestAppRefusal,
	shareableOutputRevision,
} from "./os-share-guest-access";
import {
	omitUnsharedContent,
	readSharedOutputContent,
} from "./os-share-resource-read";

/**
 * Read a granted Output for the guest's client. Only slots the manifest
 * grants `outputs.read` on, and only Outputs whose access envelope names no
 * sources: a guest has no connected accounts to re-check source access with.
 */
export async function readGuestAppSlot(
	db: DbQueryClient,
	scope: Pick<
		GuestAppScope,
		"organizationId" | "workspaceId" | "shareAccess" | "canEdit"
	>,
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>,
	slot: string,
) {
	if (
		!appRuntimePermission({
			role: GUEST_ROLE,
			grants,
			operation: "outputs.read",
			slot,
		}).allowed
	)
		return null;
	const shared = await guestSlotFile(db, scope, slot);
	if (!shared) return null;
	return guestFileRead(
		scope,
		shared.output,
		shared.revision,
		guestMayWrite(scope, grants, slot),
	);
}

/**
 * The file a slot is bound to in the visitor's workspace with its current
 * revision, or null: only a Tedix file whose current revision carries no
 * data from connected accounts.
 */
async function guestSlotFile(
	db: DbQueryClient,
	scope: Pick<GuestAppScope, "organizationId" | "workspaceId">,
	slot: string,
	readBody = true,
) {
	const [resource] = await listOsWorkspaceResources(db, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		status: "active",
		slots: [slot],
		limit: 1,
	});
	if (
		!resource ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "output"
	)
		return null;
	return shareableOutputRevision(
		db,
		scope,
		resource.providerResourceId,
		readBody,
	);
}

/** A revision a visitor may read: one that names no connected-account source. */
function sourceless(revision: Pick<OsOutputRevisionRow, "accessEnvelope">) {
	if (!revision.accessEnvelope) return false;
	try {
		const parsed = OsDerivedAccessEnvelopeSchema.safeParse(
			JSON.parse(revision.accessEnvelope),
		);
		return parsed.success && parsed.data.sources.length === 0;
	} catch {
		return false;
	}
}

async function guestFileRead(
	scope: Pick<GuestAppScope, "workspaceId" | "shareAccess">,
	output: { id: string; title: string; kind: string },
	revision: OsOutputRevisionRow,
	editable: boolean,
) {
	return {
		// The Doc, Sheet and Slides editors refuse a file that does not name
		// the workspace they were opened in, so the read says where it lives.
		output: {
			id: output.id,
			workspaceId: scope.workspaceId,
			title: output.title,
			kind: output.kind,
		},
		revision: {
			id: revision.id,
			revision: revision.revision,
			content: await readSharedOutputContent(revision, scope.shareAccess, {
				editable,
			}),
		},
	};
}

function guestMayWrite(
	scope: Pick<GuestAppScope, "canEdit">,
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>,
	slot: string,
) {
	return (
		scope.canEdit &&
		(["outputs.patch", "outputs.write"] as const).some(
			(operation) =>
				appRuntimePermission({ role: "edit", grants, operation, slot }).allowed,
		)
	);
}

export async function handleGuestAppRead(
	db: DbQueryClient,
	body: unknown,
): Promise<Response> {
	const scope = await resolveGuestAppScope(
		db,
		field(body, "sessionToken"),
		field(body, "appId"),
	);
	if (!scope) return notFound();
	const slot = field(body, "slot");
	if (typeof slot !== "string" || slot.length === 0 || slot.length > 160)
		return notFound();
	let code;
	try {
		code = await loadAppRuntimeRevision(db, scope, scope.revisionId);
	} catch {
		return notFound();
	}
	const read = await readGuestAppSlot(
		db,
		scope,
		guestAppGrants(code.grants, code.config),
		slot,
	);
	return read ? noStoreJson(read) : notFound();
}

/** The slot a visitor's call names, with the app's grants, or null. */
async function guestSlotCall(db: DbQueryClient, body: unknown) {
	const scope = await resolveGuestAppScope(
		db,
		field(body, "sessionToken"),
		field(body, "appId"),
	);
	if (!scope) return null;
	const slot = field(body, "slot");
	if (typeof slot !== "string" || slot.length === 0 || slot.length > 160)
		return null;
	let code;
	try {
		code = await loadAppRuntimeRevision(db, scope, scope.revisionId);
	} catch {
		return null;
	}
	const grants = guestAppGrants(code.grants, code.config);
	if (await guestAppRefusal(db, scope, grants)) return null;
	return { scope, slot, grants };
}

/**
 * Save a visitor's change to one of the app's files. Allowed only when the
 * link lets its invited people edit and this session proved an invited
 * email; the app must grant writing on the slot, and the file must carry no
 * data from connected accounts. The save is recorded under the share
 * session, which holds the visitor's verified email.
 */
export async function handleGuestAppSave(
	db: DbQueryClient,
	body: unknown,
): Promise<Response> {
	const call = await guestSlotCall(db, body);
	if (!call || !call.scope.canEdit) return notFound();
	const { scope, slot, grants } = call;
	const mayWrite = guestMayWrite(scope, grants, slot);
	if (!mayWrite) return notFound();
	const baseRevision = field(body, "baseRevision");
	if (!Number.isInteger(baseRevision) || Number(baseRevision) < 1)
		return notFound();
	const rawPatch = field(body, "patch");
	if (
		new TextEncoder().encode(JSON.stringify(rawPatch) ?? "").length >
		OS_OUTPUT_CONTENT_MAX_BYTES
	)
		return noStoreJson(
			{
				code: "BAD_REQUEST",
				message: "This change is too large to save",
			},
			400,
		);
	const patch = OsOutputContentPatchSchema.safeParse(rawPatch);
	if (!patch.success) return notFound();
	const file = await guestSlotFile(db, scope, slot, false);
	if (!file) return notFound();
	if (patch.data.kind !== file.output.kind)
		return noStoreJson(
			{
				code: "BAD_REQUEST",
				message: "This change does not fit this file",
			},
			400,
		);
	const current = async (readBody = true) => {
		const shared = await guestSlotFile(db, scope, slot, readBody);
		if (!shared || shared.output.id !== file.output.id)
			throw new ORPCError("NOT_FOUND", { message: "Share link not found" });
		return shared;
	};
	try {
		return noStoreJson(
			await saveOsOutputPatch(db, {
				output: file.output,
				reloadOutput: async () => (await current(false)).output,
				currentRevision: async () => (await current()).revision,
				canReadRevision: async (revision) => sourceless(revision),
				baseRevision: Number(baseRevision),
				patch: patch.data,
				...(field(body, "explicit") === true
					? { note: "Saved through a share link" }
					: { autosave: true }),
				expectedWorkspaceId: scope.workspaceId,
				creator: {
					kind: "service",
					id: `${SHARE_SESSION_PRINCIPAL_KIND}:${scope.shareSessionId}`,
				},
				producer: { skillRunId: null, skillId: null },
				accessEnvelope: EMPTY_OUTPUT_ACCESS_ENVELOPE,
			}),
		);
	} catch (error) {
		if (error instanceof ORPCError && error.code === "CONFLICT")
			return noStoreJson(
				{
					code: "CONFLICT",
					message: error.message,
					data: error.data,
				},
				409,
			);
		if (error instanceof ORPCError && error.code === "BAD_REQUEST")
			return noStoreJson({ code: "BAD_REQUEST", message: error.message }, 400);
		return notFound();
	}
}

/** What changed in a granted file since a revision the visitor holds. */
export async function handleGuestAppChanges(
	db: DbQueryClient,
	body: unknown,
): Promise<Response> {
	const call = await guestSlotCall(db, body);
	const sinceRevision = field(body, "sinceRevision");
	if (
		!call ||
		!Number.isInteger(sinceRevision) ||
		Number(sinceRevision) < 1 ||
		!appRuntimePermission({
			role: GUEST_ROLE,
			grants: call.grants,
			operation: "outputs.read",
			slot: call.slot,
		}).allowed
	)
		return notFound();
	const file = await guestSlotFile(db, call.scope, call.slot, false);
	if (!file) return notFound();
	return noStoreJson(
		await osOutputChangesSince(db, {
			output: file.output,
			current: file.revision,
			sinceRevision: Number(sinceRevision),
			canReadRevision: async (revision) => sourceless(revision),
			projectContent: (content) =>
				omitUnsharedContent(
					content,
					call.scope.shareAccess,
					guestMayWrite(call.scope, call.grants, call.slot),
				),
		}),
	);
}

/**
 * A granted file at its current revision, or at a numbered one the visitor's
 * unsaved changes were made against.
 */
export async function handleGuestAppRevision(
	db: DbQueryClient,
	body: unknown,
): Promise<Response> {
	const call = await guestSlotCall(db, body);
	const number = field(body, "revision");
	if (
		!call ||
		(number !== undefined &&
			(!Number.isInteger(number) || Number(number) < 1)) ||
		!appRuntimePermission({
			role: GUEST_ROLE,
			grants: call.grants,
			operation: "outputs.read",
			slot: call.slot,
		}).allowed
	)
		return notFound();
	const file = await guestSlotFile(db, call.scope, call.slot);
	if (!file) return notFound();
	let revision: OsOutputRevisionRow | undefined = file.revision;
	if (number !== undefined && Number(number) !== file.revision.revision) {
		revision = await readFullOutputRevision(db, {
			organizationId: call.scope.organizationId,
			outputId: file.output.id,
			revision: Number(number),
		});
		if (!revision || !sourceless(revision)) return notFound();
	}
	return noStoreJson(
		await guestFileRead(
			call.scope,
			file.output,
			revision,
			guestMayWrite(call.scope, call.grants, call.slot),
		),
	);
}

/** One image stored with a granted file, as a data URL. */
export async function handleGuestAppImage(
	db: DbQueryClient,
	body: unknown,
): Promise<Response> {
	const call = await guestSlotCall(db, body);
	const url = field(body, "url");
	if (
		!call ||
		typeof url !== "string" ||
		!outputAssetDigest(url) ||
		!appRuntimePermission({
			role: GUEST_ROLE,
			grants: call.grants,
			operation: "outputs.read",
			slot: call.slot,
		}).allowed
	)
		return notFound();
	const file = await guestSlotFile(db, call.scope, call.slot);
	if (!file) return notFound();
	const dataUrl = await readOutputAsset(
		{ organizationId: call.scope.organizationId, outputId: file.output.id },
		url,
	);
	return dataUrl ? noStoreJson({ dataUrl }) : notFound();
}
