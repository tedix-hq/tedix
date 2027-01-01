/**
 * Filing mailed attachments into workspaces. A proposal files nothing; a file
 * is written only on a person's yes, or for a sender whose mail a person chose
 * to have filed by itself.
 */

import type { EmailAuthResults } from "@tedix/api-contract/schemas/tedi-email";
import type { EmailFilingView } from "@tedix/api-contract/schemas/tedi-email-filing";
import {
	type WorkspaceFileManifest,
	WorkspaceFileManifestSchema,
	workspaceFileKey,
} from "@tedix/api-contract/schemas/workspace-files";
import { roleImpliesPermission } from "@tedix/auth/rbac";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import {
	getOsWorkspace,
	isOsWorkspaceVisibleTo,
	listOsWorkspaces,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { recordTediEmailEvent } from "@tedix/db/queries/tedi-email/events";
import {
	claimFiling,
	findSenderAutoFiling,
	findSenderFilingPlace,
	listAttachmentFilings,
	listFilableAttachments,
	releaseFiling,
	saveFilingProposal,
	type TediEmailFilingRow,
} from "@tedix/db/queries/tedi-email/filing";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { isSenderAuthenticated } from "../lib/inbound-email-policy";
import { validatedWorkspaceFileMime } from "../lib/workspace-file-validation";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { publishWorkspaceFile } from "../rpc/routers/os-workspace-file-publish";
import { queryDb } from "../rpc/routers/workspace-request-context";
import { resolveOsWorkspaceContentViewer } from "./os-workspace-visibility";
import {
	chooseFilingPlaces,
	type FilingWorkspace,
	plainFileName,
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

/** The workspaces this caller can open, with the folders each already uses. */
async function filingWorkspaces(
	context: BaseContext,
	organizationId: string,
): Promise<FilingWorkspace[]> {
	const rows = await listOsWorkspaces(
		queryDb(context),
		organizationId,
		await resolveOsWorkspaceContentViewer(context),
		{ status: "active" },
	);
	return Promise.all(
		rows.slice(0, WORKSPACE_LIMIT).map(async (row) => ({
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
	const senders = await Promise.all(
		[...new Set(attachments.map((item) => item.sender))].map(async (sender) => {
			const [place, auto] = await Promise.all([
				findSenderFilingPlace(context.db, { ...mailbox, sender }),
				findSenderAutoFiling(context.db, { ...mailbox, sender }),
			]);
			return { sender, place, auto };
		}),
	);

	type Place = Pick<
		TediEmailFilingRow,
		"workspaceId" | "folderPath" | "fileName" | "reason"
	> & { outputId: string | null };
	const places = new Map<string, Place>();
	const unplaced: Attachment[] = [];
	for (const attachment of attachments) {
		const row = byAttachment.get(attachment.id);
		if (row?.outputId) {
			places.set(attachment.id, row);
			continue;
		}
		const learned = senders.find(
			(item) => item.sender === attachment.sender,
		)?.place;
		// A mail already being filed keeps its other suggestions: the place a
		// person picks for one attachment is for the sender's next mail.
		const sameMail =
			row &&
			stored.some(
				(other) => other.messageId === row.messageId && other.outputId,
			);
		if (sameMail && workspaceById.has(row.workspaceId)) {
			places.set(attachment.id, row);
		} else if (learned && workspaceById.has(learned.workspaceId)) {
			places.set(attachment.id, {
				workspaceId: learned.workspaceId,
				folderPath: learned.folderPath,
				fileName: row?.fileName ?? plainFileName(attachment),
				reason: learned.corrected
					? `You moved the last file from ${attachment.sender} here.`
					: `You filed the last file from ${attachment.sender} here.`,
				outputId: null,
			});
		} else if (row && workspaceById.has(row.workspaceId)) {
			places.set(attachment.id, row);
		} else {
			unplaced.push(attachment);
		}
	}
	const [first, ...rest] = workspaces;
	if (first && unplaced.length > 0) {
		const choices = await chooseFilingPlaces(
			context.env,
			{
				organizationId: mailbox.organizationId,
				tediId: mailbox.tediId,
				userId: context.user?.sub,
			},
			unplaced,
			[first, ...rest],
		);
		for (const [attachmentId, choice] of choices)
			places.set(attachmentId, { ...choice, outputId: null });
	}

	const filings: EmailFilingView["filings"] = [];
	for (const attachment of attachments) {
		const place = places.get(attachment.id);
		const workspace = place && workspaceById.get(place.workspaceId);
		// A file in a workspace this caller cannot open is not described to them.
		if (!place || !workspace) continue;
		const row = byAttachment.get(attachment.id);
		// Keep what is shown, so a later yes knows whether the person moved it.
		// Another viewer's narrower list never replaces a stored proposal.
		if (
			!row?.outputId &&
			(!row || workspaceById.has(row.workspaceId)) &&
			(row?.workspaceId !== place.workspaceId ||
				row.folderPath !== place.folderPath ||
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
			canBeAutomatic: Boolean(item.place),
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
) {
	const outputId = await fileId(attachment.id, place.workspaceId);
	const filedAt = new Date().toISOString();
	const claim = {
		...mailbox,
		attachmentId: attachment.id,
		outputId,
	};
	const claimed = await claimFiling(context.db, {
		...claim,
		...place,
		messageId: attachment.messageId,
		sender: attachment.sender,
		filedBy: userId,
		filedAt,
	});
	if (!claimed) return;
	try {
		const object = attachment.r2Key
			? await context.env.TEDI_R2_BUCKET.get(attachment.r2Key)
			: null;
		if (!object)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Attachment bytes were not stored for this message",
			);
		const bytes = new Uint8Array(await object.arrayBuffer());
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
	const [attachments, workspaces] = await Promise.all([
		filableAttachments(context, { ...mailbox, threadId }),
		filingWorkspaces(context, mailbox.organizationId),
	]);
	const stored = await listAttachmentFilings(context.db, {
		...mailbox,
		messageIds: [...new Set(attachments.map((item) => item.messageId))],
	});
	// Check every item before writing any, so "accept all" does not stop halfway
	// on a bad choice.
	const planned = items.map((item) => {
		const attachment = attachments.find((row) => row.id === item.attachmentId);
		if (!attachment)
			throw createError(ErrorCodes.NOT_FOUND, "Email attachment not found");
		if (!workspaces.some((row) => row.id === item.workspaceId))
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		return { item, attachment };
	});
	for (const { item, attachment } of planned) {
		const proposal = stored.find((row) => row.attachmentId === attachment.id);
		await fileAttachment(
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
		);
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
	const auto = await findSenderAutoFiling(context.db, { ...mailbox, sender });
	if (!auto) return;
	const [member, place] = await Promise.all([
		getMemberAccessByUserId(context.db, mailbox.organizationId, auto.enabledBy),
		findSenderFilingPlace(context.db, { ...mailbox, sender }),
	]);
	if (
		member?.status !== "active" ||
		!roleImpliesPermission([member.role], "os:author") ||
		!place
	)
		return;
	const workspace = await getOsWorkspace(queryDb(context), {
		organizationId: mailbox.organizationId,
		workspaceId: place.workspaceId,
	});
	if (
		workspace?.status !== "active" ||
		!isOsWorkspaceVisibleTo(workspace, {
			userIds: [auto.enabledBy, member.userId].filter((id) => id !== null),
		})
	)
		return;
	for (const attachment of attachments)
		await fileAttachment(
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
		);
}
