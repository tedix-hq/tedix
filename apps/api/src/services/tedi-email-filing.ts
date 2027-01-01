/**
 * Filing mailed attachments into workspaces. A proposal files nothing; a file
 * is written only on a person's yes, or for a sender whose mail a person chose
 * to have filed by itself.
 */

import { ORPCError } from "@orpc/server";
import type { EmailAuthResults } from "@tedix/api-contract/schemas/tedi-email";
import type { EmailFilingView } from "@tedix/api-contract/schemas/tedi-email-filing";
import {
	type WorkspaceFileManifest,
	WorkspaceFileManifestSchema,
	workspaceFileKey,
} from "@tedix/api-contract/schemas/workspace-files";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { listOsWorkspaces } from "@tedix/db/queries/os-workspaces/workspaces";
import { recordTediEmailEvent } from "@tedix/db/queries/tedi-email/events";
import {
	claimFiling,
	findSenderAutoFiling,
	findSenderFilingPlace,
	listAttachmentFilings,
	listFilableAttachments,
	releaseFiling,
	saveFilingProposal,
} from "@tedix/db/queries/tedi-email/filing";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { isSenderAuthenticated } from "../lib/inbound-email-policy";
import { validatedWorkspaceFileMime } from "../lib/workspace-file-validation";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import {
	isPersonInTedix,
	userHoldsPermission,
} from "../rpc/orpc-authorization";
import { personContext } from "../rpc/person-context";
import { publishWorkspaceFile } from "../rpc/routers/os-workspace-file-publish";
import { requireWorkspace } from "../rpc/routers/workspace-guards";
import { queryDb } from "../rpc/routers/workspace-request-context";
import {
	listOsWorkspacesVisibleToPerson,
	resolveOsWorkspaceContentViewer,
} from "./os-workspace-visibility";
import {
	type FilingWorkspace,
	plainFileName,
	suggestFilingPlace,
} from "./tedi-email-filing-choice";
import { listOsOutputFolders } from "./workspace-output-storage-reads";

type Mailbox = { tediId: string; organizationId: string };
type Attachment = Awaited<ReturnType<typeof listFilableAttachments>>[number];

const WORKSPACE_LIMIT = 30;

/** Signature logos pasted into a mail are not files anyone wants filed. */
function isFilable(attachment: Attachment) {
	return (
		Boolean(attachment.r2Key) &&
		(attachment.size ?? 0) > 0 &&
		!(
			attachment.disposition === "inline" &&
			attachment.contentId &&
			attachment.contentType?.startsWith("image/") &&
			(attachment.size ?? 0) < 100_000
		)
	);
}

async function filableAttachments(
	context: BaseContext,
	scope: Mailbox & ({ threadId: string } | { messageId: string }),
) {
	return (await listFilableAttachments(context.db, scope)).filter(isFilable);
}

/** Re-read the person's authority, including grants removed since a proposal. */
async function filingAuthor(
	context: BaseContext,
	organizationId: string,
	userId: string,
) {
	const member = await getMemberByUserId(context.db, organizationId, userId);
	const person = personContext(
		context.env,
		context.db,
		organizationId,
		member,
		context.url.href,
	);
	if (!person) return null;
	// A signed-in person can also use the current verified session's grants.
	if (
		context.organizationId === organizationId &&
		context.user?.sub === userId &&
		isPersonInTedix(context)
	) {
		person.user = context.user;
		person.crossTenantOverrideActive = context.crossTenantOverrideActive;
	}
	return userHoldsPermission(person, "os:author") ? person : null;
}

/** The same author and workspace checks as an ordinary file upload. */
async function canFileInWorkspace(
	author: BaseContext | null,
	workspaceId: string,
) {
	if (!author) return false;
	try {
		return (await requireWorkspace(author, workspaceId)).status === "active";
	} catch (error) {
		if (error instanceof ORPCError && error.code === ErrorCodes.NOT_FOUND)
			return false;
		throw error;
	}
}

/** Writable workspaces, with the folders each already uses. */
async function filingWorkspaces(
	context: BaseContext,
	organizationId: string,
): Promise<FilingWorkspace[]> {
	const userId = context.user?.sub;
	if (!userId || !isPersonInTedix(context)) return [];
	const author = await filingAuthor(context, organizationId, userId);
	if (!author) return [];
	const rows = await listOsWorkspaces(
		queryDb(context),
		organizationId,
		await resolveOsWorkspaceContentViewer(author),
		{ status: "active", limit: WORKSPACE_LIMIT },
	);
	return Promise.all(
		rows.map(async (row) => ({
			id: row.id,
			name: row.name,
			folders: await listOsOutputFolders(queryDb(context), {
				organizationId,
				workspaceId: row.id,
			}),
		})),
	);
}

export async function proposeEmailFiling(
	context: BaseContext,
	mailbox: Mailbox,
	threadId: string,
): Promise<EmailFilingView> {
	const attachments = await filableAttachments(context, {
		...mailbox,
		threadId,
	});
	if (attachments.length === 0)
		return { filings: [], workspaces: [], senders: [] };
	const [workspaces, stored] = await Promise.all([
		filingWorkspaces(context, mailbox.organizationId),
		listAttachmentFilings(context.db, {
			...mailbox,
			messageIds: [...new Set(attachments.map((item) => item.messageId))],
		}),
	]);
	const byAttachment = new Map(stored.map((row) => [row.attachmentId, row]));
	const workspaceById = new Map(workspaces.map((item) => [item.id, item]));
	const filed = stored.filter((row) => row.outputId);
	const [filedWorkspaces, senders] = await Promise.all([
		listOsWorkspacesVisibleToPerson(context, mailbox.organizationId, [
			...new Set(filed.map((row) => row.workspaceId)),
		]),
		Promise.all(
			[...new Set(attachments.map((item) => item.sender))].map(
				async (sender) => {
					const [place, auto] = await Promise.all([
						findSenderFilingPlace(context.db, { ...mailbox, sender }),
						findSenderAutoFiling(context.db, { ...mailbox, sender }),
					]);
					// A correction teaches the next message, not its sibling attachments.
					const previous =
						place && filed.some((row) => row.messageId === place.messageId)
							? await findSenderFilingPlace(context.db, {
									...mailbox,
									sender,
									excludeMessageId: place.messageId,
								})
							: null;
					return { sender, place, previous, auto };
				},
			),
		),
	]);
	const [first, ...rest] = workspaces;
	const filings: EmailFilingView["filings"] = [];
	for (const attachment of attachments) {
		const row = byAttachment.get(attachment.id);
		const history = senders.find((item) => item.sender === attachment.sender);
		const learned =
			history?.place?.messageId === attachment.messageId
				? history.previous
				: history?.place;
		// A person's choice applies to future mail. Recompute unfiled proposals:
		// old suggestions may have been influenced by sender-supplied names.
		const suggested =
			learned && workspaceById.has(learned.workspaceId)
				? {
						workspaceId: learned.workspaceId,
						folderPath: learned.folderPath,
						reason: learned.corrected
							? `You moved the last file from ${attachment.sender} here.`
							: `You filed the last file from ${attachment.sender} here.`,
					}
				: first &&
					suggestFilingPlace({ contentType: attachment.contentType }, [
						first,
						...rest,
					]);
		const place = row?.outputId
			? row
			: suggested && {
					...suggested,
					fileName: plainFileName(attachment),
					outputId: null,
				};
		if (!place) continue;
		const workspace = (place.outputId ? filedWorkspaces : workspaceById).get(
			place.workspaceId,
		);
		if (!workspace) continue;
		// Keep what is shown, so a later yes knows whether the person moved it.
		// Another viewer's narrower list never replaces a stored proposal.
		if (
			!row?.outputId &&
			(!row || workspaceById.has(row.workspaceId)) &&
			(row?.workspaceId !== place.workspaceId ||
				row.folderPath !== place.folderPath ||
				row.fileName !== place.fileName ||
				row.reason !== place.reason)
		)
			await saveFilingProposal(context.db, {
				attachmentId: attachment.id,
				...mailbox,
				messageId: attachment.messageId,
				sender: attachment.sender,
				workspaceId: place.workspaceId,
				folderPath: place.folderPath,
				fileName: place.fileName,
				reason: place.reason,
			});
		filings.push({
			attachmentId: attachment.id,
			messageId: attachment.messageId,
			sender: attachment.sender,
			originalName: attachment.filename ?? "Unnamed attachment",
			workspaceId: workspace.id,
			workspaceName: workspace.name,
			folderPath: place.folderPath,
			fileName: place.fileName,
			reason: place.reason,
			outputId: place.outputId,
		});
	}
	return {
		filings,
		workspaces,
		senders: senders.map((item) => ({
			sender: item.sender,
			automatic: Boolean(item.auto),
			canBeAutomatic:
				item.place !== null && workspaceById.has(item.place.workspaceId),
		})),
	};
}

async function fileId(attachmentId: string, workspaceId: string) {
	const hash = await sha256Hex(
		`tedi-email-filing:${attachmentId}:${workspaceId}`,
	);
	return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Copy one attachment into a workspace file, once. */
async function fileAttachment(
	context: BaseContext,
	mailbox: Mailbox,
	attachment: Attachment,
	place: {
		workspaceId: string;
		folderPath: string | null;
		fileName: string;
		reason: string;
		corrected: boolean;
	},
	userId: string,
	stillAllowed: () => Promise<boolean>,
) {
	const object = attachment.r2Key
		? await context.env.TEDI_R2_BUCKET.get(attachment.r2Key)
		: null;
	if (!object)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Attachment bytes were not stored for this message",
		);
	const bytes = new Uint8Array(await object.arrayBuffer());
	const outputId = await fileId(attachment.id, place.workspaceId);
	const filedAt = new Date().toISOString();
	const claim = {
		...mailbox,
		attachmentId: attachment.id,
		outputId,
	};
	if (!(await stillAllowed())) return false;
	const claimed = await claimFiling(context.db, {
		...claim,
		...place,
		messageId: attachment.messageId,
		sender: attachment.sender,
		filedBy: userId,
		filedAt,
	});
	if (!claimed) return true;
	try {
		const claimedType = attachment.contentType?.split(";")[0]?.trim();
		const manifest: WorkspaceFileManifest = WorkspaceFileManifestSchema.parse({
			organizationId: mailbox.organizationId,
			workspaceId: place.workspaceId,
			resourceId: outputId,
			filename: place.fileName,
			mimeType: validatedWorkspaceFileMime(
				{
					mimeType: /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(claimedType ?? "")
						? claimedType!
						: "application/octet-stream",
					filename: place.fileName,
				},
				bytes.subarray(0, 512),
			),
			mimeValidated: true,
			size: bytes.byteLength,
			createdByKind: "user",
			createdById: userId,
			createdAt: filedAt,
			expiresAt: filedAt,
		});
		const key = workspaceFileKey(
			mailbox.organizationId,
			place.workspaceId,
			outputId,
		);
		await context.env.SKILL_ARTIFACTS.put(key, bytes, {
			httpMetadata: { contentType: manifest.mimeType },
		});
		await context.env.SKILL_ARTIFACTS.put(
			`${key}.json`,
			JSON.stringify(manifest),
		);
		await publishWorkspaceFile(
			context,
			manifest,
			true,
			undefined,
			place.folderPath ?? undefined,
			`Filed from the email "${attachment.subject.slice(0, 120)}" from ${attachment.sender}`,
		);
	} catch (error) {
		await releaseFiling(context.db, claim);
		throw error;
	}
	await recordTediEmailEvent(context.db, {
		...mailbox,
		messageId: attachment.messageId,
		eventType: "attachment_filed",
		provider: "tedix",
		payload: {
			attachmentId: attachment.id,
			workspaceId: place.workspaceId,
			outputId,
			filedBy: userId,
		},
	});
	return true;
}

export async function fileEmailAttachments(
	context: BaseContext,
	mailbox: Mailbox,
	threadId: string,
	items: {
		attachmentId: string;
		workspaceId: string;
		folderPath: string | null;
		fileName: string;
	}[],
	userId: string,
) {
	const [attachments, author] = await Promise.all([
		filableAttachments(context, { ...mailbox, threadId }),
		filingAuthor(context, mailbox.organizationId, userId),
	]);
	const stored = await listAttachmentFilings(context.db, {
		...mailbox,
		messageIds: [...new Set(attachments.map((item) => item.messageId))],
	});
	// Check every item before writing any, so "accept all" does not stop halfway
	// on a bad choice.
	const planned = await Promise.all(
		items.map(async (item) => {
			const attachment = attachments.find(
				(row) => row.id === item.attachmentId,
			);
			if (!attachment)
				throw createError(ErrorCodes.NOT_FOUND, "Email attachment not found");
			if (!(await canFileInWorkspace(author, item.workspaceId)))
				throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
			return { item, attachment };
		}),
	);
	for (const { item, attachment } of planned) {
		const proposal = stored.find((row) => row.attachmentId === attachment.id);
		if (proposal?.outputId) continue;
		const allowed = await fileAttachment(
			context,
			mailbox,
			attachment,
			{
				workspaceId: item.workspaceId,
				folderPath: item.folderPath,
				fileName: item.fileName,
				reason: proposal?.reason ?? "Filed by hand.",
				corrected:
					Boolean(proposal) &&
					(proposal?.workspaceId !== item.workspaceId ||
						proposal.folderPath !== item.folderPath),
			},
			userId,
			async () =>
				canFileInWorkspace(
					await filingAuthor(context, mailbox.organizationId, userId),
					item.workspaceId,
				),
		);
		if (!allowed)
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	}
	return proposeEmailFiling(context, mailbox, threadId);
}

/**
 * File a new mail's attachments for a sender a person chose to trust with
 * that. The mail must carry the sender's own DKIM or DMARC pass, and the
 * person must still be able to write to the workspace.
 */
export async function autoFileEmailAttachments(
	context: BaseContext,
	mailbox: Mailbox,
	messageId: string,
	authResults: EmailAuthResults | undefined,
) {
	const attachments = await filableAttachments(context, {
		...mailbox,
		messageId,
	});
	const sender = attachments[0]?.sender;
	if (!sender || !isSenderAuthenticated(sender, authResults)) return;
	const senderScope = { ...mailbox, sender };
	const [auto, place] = await Promise.all([
		findSenderAutoFiling(context.db, senderScope),
		findSenderFilingPlace(context.db, senderScope),
	]);
	if (!auto || !place) return;
	if (
		!(await canFileInWorkspace(
			await filingAuthor(context, mailbox.organizationId, auto.enabledBy),
			place.workspaceId,
		))
	)
		return;
	for (const attachment of attachments) {
		const allowed = await fileAttachment(
			context,
			mailbox,
			attachment,
			{
				workspaceId: place.workspaceId,
				folderPath: place.folderPath,
				fileName: plainFileName(attachment),
				reason: `Filed automatically: you turned this on for ${sender}.`,
				corrected: false,
			},
			auto.enabledBy,
			async () => {
				const [current, author] = await Promise.all([
					findSenderAutoFiling(context.db, senderScope),
					filingAuthor(context, mailbox.organizationId, auto.enabledBy),
				]);
				return (
					current?.enabledBy === auto.enabledBy &&
					current.enabledAt === auto.enabledAt &&
					(await canFileInWorkspace(author, place.workspaceId))
				);
			},
		);
		if (!allowed) return;
	}
}
