import type {
	OsShareInvitee,
	OsShareLink,
} from "@tedix/api-contract/schemas/os-share-links";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { osShareTitleSlug } from "@tedix/api-contract/utils/share-slug";
import { sharedSheetContent } from "../../../api/src/lib/os-share-sheet";
import { RpcError } from "./core";
import { latestRevision, localEditorDefinition } from "./lookups";
import {
	isLocalShareActive,
	localShareInvitees,
	localShareKey,
	localShareLinks,
} from "./sharing";
import { state } from "./state";

type FileGuestSession = {
	publicId: string;
	access: OsShareLink["access"];
	inviteeId?: string;
	preview: boolean;
};

const sessions = new Map<string, FileGuestSession>();
const codes = new Map<string, { code: string; expiresAt: number }>();
const organization = { name: "PricePilot", logoUrl: null };
const refused = { status: 404, body: "Share link not found" };
const ok = (body: unknown) => ({ status: 200, body });

export function resetLocalFileGuests() {
	sessions.clear();
	codes.clear();
}

function findFileLink(publicId: unknown) {
	for (const links of localShareLinks.values()) {
		const link = links.find(
			(link) => link.resourceType === "output" && link.publicId === publicId,
		);
		if (link) return link;
	}
}

function namedEditor(link: OsShareLink, invitee?: OsShareInvitee) {
	if (
		link.access !== "invited" ||
		link.revisionMode !== "living" ||
		invitee?.fileRole !== "edit" ||
		!invitee.userId
	)
		return null;
	const output = state.outputs.find(
		(row) => row.id === link.resourceId && row.status === "active",
	);
	const content = state.outputRevisions.find(
		(row) => row.id === output?.currentRevisionId,
	)?.content;
	return output?.workspaceId && content?.kind === "document" && !content.file
		? { userId: invitee.userId, workspaceId: output.workspaceId }
		: null;
}

export const LOCAL_SHARED_FILE_OPEN = "osShares/shares/openFile";
const editorProcedures = new Set([
	LOCAL_SHARED_FILE_OPEN,
	"osWorkspaces/outputs/get",
	"osWorkspaces/outputs/changes",
	"osWorkspaces/outputs/history",
	"osWorkspaces/outputs/image",
	"osWorkspaces/outputs/uploadImage",
	"osWorkspaces/outputs/patch",
]);

/** A verified sample recipient can use only their file's editor operations. */
export function authorizeLocalFileGuestRpc(
	token: string,
	procedure: string,
	body: unknown,
) {
	const session = sessions.get(token);
	const link = findFileLink(session?.publicId);
	const input = asRecord(body);
	if (
		!session ||
		session.preview ||
		!link ||
		!isLocalShareActive(link) ||
		session.access !== link.access ||
		link.resourceId !== input?.outputId ||
		!editorProcedures.has(procedure) ||
		input?.suggesting === true
	)
		throw new RpcError(
			"FORBIDDEN",
			"This operation is outside your sample file access.",
		);
	const invitee = localShareInvitees
		.get(link.id)
		?.find((person) => person.id === session.inviteeId);
	const editor = namedEditor(link, invitee);
	if (!editor)
		throw new RpcError(
			"FORBIDDEN",
			"You no longer have edit access to this sample document.",
		);
	if (
		input?.expectedWorkspaceId !== undefined &&
		input.expectedWorkspaceId !== editor.workspaceId
	)
		throw new RpcError(
			"FORBIDDEN",
			"Reopen the sample document in its current workspace.",
		);
	return editor;
}

export function localSharedFileEditor(workspaceId: string) {
	const slot = "doc";
	const { manifest, files } = localEditorDefinition("document", slot, {
		liveDocument: false,
	}).gadgets[0]!;
	return {
		fileRole: "edit" as const,
		workspaceId,
		slot,
		manifest,
		files: files ?? {},
	};
}

function fileSharePayload(link: OsShareLink, invitee?: OsShareInvitee) {
	const output = state.outputs.find(
		(row) => row.id === link.resourceId && row.status === "active",
	);
	if (!output) return null;
	const revisions = state.outputRevisions.filter(
		(row) => row.outputId === output.id,
	);
	const revision =
		link.revisionMode === "pinned"
			? revisions.find((row) => row.id === link.pinnedRevisionId)
			: latestRevision(revisions);
	if (!revision) return null;
	const content = revision.content;
	return {
		organization,
		access: link.access,
		canManage: false,
		sampleGuestEmail: invitee?.email,
		fileRole: namedEditor(link, invitee) ? "edit" : "view",
		share: {
			id: link.id,
			publicId: link.publicId,
			access: link.access,
			resourceType: "output",
			role: link.role,
			effectiveRole: "viewer",
			revisionMode: link.revisionMode,
			note: link.note,
			expiresAt: link.expiresAt,
			createdAt: link.createdAt,
			slug: osShareTitleSlug(output.title),
			policyReason: link.policyReason,
		},
		resource: {
			type: "output",
			output: { id: output.id, title: output.title },
			revision: {
				id: revision.id,
				revision: revision.revision,
				content:
					content.kind === "sheet"
						? { ...content, ...sharedSheetContent(content.workbook) }
						: content,
			},
		},
	};
}

function openFile(
	link: OsShareLink,
	preview: boolean,
	invitee?: OsShareInvitee,
) {
	const payload = fileSharePayload(link, invitee);
	if (!payload) return refused;
	const sessionToken = localShareKey();
	sessions.set(sessionToken, {
		publicId: link.publicId,
		access: link.access,
		inviteeId: invitee?.id,
		preview,
	});
	return ok({ ...payload, sessionToken });
}

/** Sample files use the actual fixture link and invite list, without mail or accounts. */
export function handleLocalFileGuestShare(path: string, body: unknown) {
	const input = asRecord(body);
	const preview = input?.preview === true;
	const session =
		path === "/api/os-shared/session" && typeof input?.sessionToken === "string"
			? sessions.get(input.sessionToken)
			: undefined;
	const link = findFileLink(session?.publicId ?? input?.id);
	if (!link) return session ? refused : null;
	if (!isLocalShareActive(link)) return refused;
	const invitees = localShareInvitees.get(link.id) ?? [];

	switch (path) {
		case "/api/os-shared/open": {
			if (link.access === "organization") return ok({ needsSignIn: true });
			if (link.access === "anyone_with_link") return openFile(link, preview);
			return ok({ needsEmailCode: true, organization, sampleEmail: true });
		}
		case "/api/os-shared/session": {
			if (
				!session ||
				session.preview !== preview ||
				session.access !== link.access
			)
				return refused;
			const invitee = invitees.find(
				(person) => person.id === session.inviteeId,
			);
			if (link.access === "invited" && !invitee) return refused;
			const payload = fileSharePayload(link, invitee);
			return payload ? ok(payload) : refused;
		}
		case "/api/os-shared/email/request":
		case "/api/os-shared/email/verify": {
			const email =
				typeof input?.email === "string"
					? input.email.trim().toLowerCase()
					: "";
			if (link.access !== "invited" || !email || email.length > 254)
				return refused;
			const key = `${link.id}:${preview}:${email}`;
			if (path === "/api/os-shared/email/request") {
				// Every sample address gets a code; only an invitee can use one.
				const code = String(
					crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000,
				).padStart(6, "0");
				codes.set(key, { code, expiresAt: Date.now() + 10 * 60_000 });
				return ok({ sampleCode: code });
			}
			const challenge = codes.get(key);
			const invitee = invitees.find((person) => person.email === email);
			if (
				!invitee ||
				!challenge ||
				challenge.expiresAt <= Date.now() ||
				challenge.code !== input?.code
			)
				return refused;
			codes.delete(key);
			return openFile(link, preview, invitee);
		}
		default:
			return null;
	}
}
