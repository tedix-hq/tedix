import {
	APP_RUNTIME_ENTRY,
	type AppRuntimeFiles,
	type AppRuntimeOperation,
	type AppRuntimeRole,
} from "../schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { sha256Hex } from "@tedix/worker-kit/crypto";
/** True when a manifest describes an app that runs its own code. */
export function isAppRuntimeManifest(
	manifest: Pick<OsGadgetManifest, "entry"> | null | undefined,
): boolean {
	return manifest?.entry.trim() === APP_RUNTIME_ENTRY;
}

export interface AppRuntimeCodeIdParts {
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
	revision: number;
	/** Present for a chat draft; the draft runs under its own id and storage. */
	draftId?: string;
	/** Digest of the signed files, so a cached isolate never outlives its code. */
	codeDigest?: string;
}

/**
 * The identity a loaded program is cached under. The host asks the Worker
 * Loader for this id and the loader keeps one isolate per id, so the id has to
 * change whenever the code can: a new revision, a different draft or
 * different files.
 */
export function appRuntimeCodeId(parts: AppRuntimeCodeIdParts): string {
	const base = `${parts.organizationId}:${parts.workspaceId}:${parts.gadgetId}:r${parts.revision}`;
	const id = parts.draftId ? `${base}:draft:${parts.draftId}` : base;
	return parts.codeDigest ? `${id}:${parts.codeDigest}` : id;
}

/** Host-authenticated identity for one call, exposed as `env.CALLER` in App.
 * Method arguments are untrusted data. Apps must validate each method and use
 * this role to separate ordinary feedback from import, export and recovery.
 * A guest name is self-reported attribution, never an authenticated user.
 */
export interface AppRuntimeCallerContext {
	readonly principal: { readonly kind: string; readonly id: string };
	readonly actorUserId?: string;
	readonly role: AppRuntimeRole;
	/** The caller is a person who administers this workspace; `role` does not say so. */
	readonly workspaceAdmin?: true;
	readonly organizationId: string;
	readonly workspaceId: string;
	readonly gadgetId: string;
	readonly preview: boolean;
	readonly guest?: { readonly name: string; readonly selfReported: true };
}

/**
 * What one app call did, as the host sees it. `changed` covers the app's own
 * storage only; grants used by the call are counted by the host itself.
 */
export interface AppInvocationResult {
	value: unknown;
	changed: boolean;
	/** Console lines the call wrote. */
	logs: number;
}

/** The app host's answer to a call: the published app's own storage changed. */
export const APP_CALL_CHANGED_HEADER = "X-Tedix-App-Changed";
/** The app host's answer to a call: nothing changed, no grant used, no log line. */
export const APP_CALL_READ_ONLY_HEADER = "X-Tedix-App-Read-Only";

/**
 * The one table that says what a role may ask the host for. A grant on the
 * manifest (`resourceGrants`) is necessary for anything that touches a
 * resource; the role decides how far that grant reaches. The matrix is data so
 * the UI, the API and the host all read the same answer.
 */
const ROLE_OPERATIONS: Record<AppRuntimeRole, readonly AppRuntimeOperation[]> =
	{
		owner: [
			"app.call",
			"outputs.read",
			"outputs.versions",
			"outputs.patch",
			"outputs.write",
			"outputs.notice",
			"outputs.signoff",
			"connections.call",
			"skills.read",
			"skills.run",
			"work.read",
			"work.setDueDate",
			"goals.read",
		],
		build: [
			"app.call",
			"outputs.read",
			"outputs.versions",
			"outputs.patch",
			"outputs.write",
			"outputs.notice",
			"outputs.signoff",
			"connections.call",
			"skills.read",
			"skills.run",
			"work.read",
			"work.setDueDate",
			"goals.read",
		],
		// A share-link visitor allowed to edit: `use`, plus saving the files
		// the app is granted. Never connected accounts or skill runs.
		edit: [
			"app.call",
			"outputs.read",
			"outputs.patch",
			"outputs.write",
			"skills.read",
			"work.read",
		],
		use: [
			"app.call",
			"outputs.read",
			"outputs.versions",
			"skills.read",
			"work.read",
			"goals.read",
		],
		viewer: [],
	};

/** Operations that need a matching slot grant on the manifest before the role is consulted. */
const GRANT_GATED: ReadonlySet<AppRuntimeOperation> = new Set([
	"outputs.read",
	"outputs.versions",
	"outputs.patch",
	"outputs.write",
	"outputs.notice",
	"outputs.signoff",
	"connections.call",
	"skills.read",
	"skills.run",
	"work.read",
	"work.setDueDate",
	"goals.read",
]);

export interface AppRuntimePermissionInput {
	role: AppRuntimeRole;
	operation: AppRuntimeOperation;
	/** Slots the manifest grants, with the operations each slot allows. */
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>;
	/** The slot the call names; required for grant-gated operations. */
	slot?: string;
}

export type AppRuntimePermission =
	| { allowed: true }
	| {
			allowed: false;
			reason: "role" | "no_grant" | "grant_operation" | "slot_required";
	  };

export function appRuntimePermission(
	input: AppRuntimePermissionInput,
): AppRuntimePermission {
	if (!appRuntimeOperationsForRole(input.role).includes(input.operation))
		return { allowed: false, reason: "role" };
	if (!GRANT_GATED.has(input.operation)) return { allowed: true };
	if (!input.slot) return { allowed: false, reason: "slot_required" };
	const grant = input.grants.find((candidate) => candidate.slot === input.slot);
	if (!grant) return { allowed: false, reason: "no_grant" };
	if (!grant.operations.includes(input.operation))
		return { allowed: false, reason: "grant_operation" };
	return { allowed: true };
}

/**
 * Whether someone who may only use an app may suggest changes to a file it
 * edits. The API still asks whether they may comment on that file, and saves
 * nothing but their own suggestions.
 */
export function appRuntimeMaySuggest(
	input: Omit<AppRuntimePermissionInput, "operation">,
): boolean {
	return (
		appRuntimePermission({ ...input, operation: "outputs.read" }).allowed &&
		input.grants.some(
			({ slot, operations }) =>
				slot === input.slot && operations.includes("outputs.patch"),
		)
	);
}

/**
 * What a granted slot is bound to, as far as a guest is concerned. `output`
 * is a Tedix Output; `shareable` is true when it carries no data from
 * connected accounts (its access envelope names no sources). Anything else
 * bound to a slot (a connection, a skill) is `other`.
 */
export type AppRuntimeGuestSlot =
	| { kind: "output"; shareable: boolean }
	| { kind: "other" };

export type AppRuntimeGuestRefusal = {
	slot: string;
	reason: "connection_grant" | "unshared_output";
};

/**
 * Whether a guest (a `use` link, no Tedix account) may open an app. A guest
 * cannot be checked against any provider's access list, so an app that may
 * reach a connected account, or read an Output holding such data, is refused:
 * its own storage could hold what the connection returned to a builder. An
 * unbound slot is refused as well, so binding it later cannot widen a link.
 */
export function appRuntimeGuestRefusal(
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>,
	slots: ReadonlyMap<string, AppRuntimeGuestSlot>,
): AppRuntimeGuestRefusal | null {
	for (const grant of grants) {
		const bound = slots.get(grant.slot);
		if (
			grant.operations.some(
				(operation) =>
					operation === "outputs.notice" ||
					operation === "outputs.signoff" ||
					operation === "connections.call" ||
					operation === "skills.run" ||
					operation === "skills.read" ||
					operation === "outputs.versions" ||
					operation === "work.read" ||
					operation === "work.setDueDate" ||
					operation === "goals.read",
			) ||
			bound?.kind === "other"
		)
			return { slot: grant.slot, reason: "connection_grant" };
		if (!bound?.shareable)
			return { slot: grant.slot, reason: "unshared_output" };
	}
	return null;
}

/** The operations a role may use at all, for display and for capability minting. */
export function appRuntimeOperationsForRole(
	role: AppRuntimeRole,
): readonly AppRuntimeOperation[] {
	// Default deny: a name outside the matrix (including Object.prototype keys) has no operations.
	return Object.hasOwn(ROLE_OPERATIONS, role) ? ROLE_OPERATIONS[role] : [];
}

/** Total length of all files; the stored `code_length`. */
export function appRuntimeCodeLength(files: AppRuntimeFiles): number {
	return Object.values(files).reduce((sum, text) => sum + text.length, 0);
}

export async function appRuntimeCodeDigest(
	files: AppRuntimeFiles,
): Promise<string> {
	const canonical = JSON.stringify(
		Object.keys(files)
			.sort()
			.map((key) => [key, files[key]]),
	);
	return await sha256Hex(canonical);
}
