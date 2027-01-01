import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { documentBlockText } from "@tedix/api-contract/utils/os-document";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listOsShareLinks } from "@tedix/db/queries/os-shares";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { z } from "zod";
import { sendTransactionalEmail } from "../lib/email";
import {
	isActive,
	stoppedByPrivateWorkspace,
} from "../lib/os-share-guest-access";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { shareUrlFor } from "../rpc/routers/share-link-shared";
import { parseDerivedAccessEnvelope } from "./os-derived-resource-access";
import {
	getOsOutputWithCurrentRevision,
	readFullOutputRevision,
} from "./workspace-output-revisions";

const contactEmail = z.email().max(254);
const reviewKey = z.strictObject({
	shareId: z.uuid(),
	programmeRevision: z.uuid(),
	contactsRevision: z.uuid(),
});
const contactsSlot = z.string().min(1).max(120);
const requestSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("review"), contactsSlot }),
	z.strictObject({
		action: z.literal("send"),
		contactsSlot,
		review: reviewKey,
		emails: z.array(contactEmail).min(1).max(50),
	}),
]);

const subject = "The programme has changed";
const noticeText = (url: string) => `See the latest programme: ${url}`;

function documentLines(content: string) {
	const parsed = OsOutputContentSchema.parse(JSON.parse(content));
	if (parsed.kind !== "document" || parsed.file) return null;
	return parsed.blocks.flatMap(documentBlockText);
}

function contactsFromSheet(content: string) {
	const sheet = OsOutputContentSchema.parse(JSON.parse(content));
	if (sheet.kind !== "sheet")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Connect a private contacts sheet",
		);
	const columns = sheet.columns.map((column) => column.trim().toLowerCase());
	const nameColumn = columns.indexOf("name");
	const emailColumn = columns.indexOf("email");
	const roleColumn = columns.indexOf("role");
	if ([nameColumn, emailColumn, roleColumn].includes(-1))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The contacts sheet needs Name, Email and Role columns",
		);
	const contacts = new Map<
		string,
		{ name: string; email: string; role: "guest" | "helper" }
	>();
	for (const row of sheet.rows) {
		const email = String(row[emailColumn] ?? "")
			.trim()
			.toLowerCase();
		const role = String(row[roleColumn] ?? "")
			.trim()
			.toLowerCase();
		if (
			!contactEmail.safeParse(email).success ||
			(role !== "guest" && role !== "helper")
		)
			continue;
		const name =
			String(row[nameColumn] ?? "")
				.trim()
				.slice(0, 200) || email;
		if (!contacts.has(email)) contacts.set(email, { name, email, role });
	}
	return contacts;
}

function unavailable(): never {
	throw createError(
		ErrorCodes.NOT_FOUND,
		"The published programme or private contacts are unavailable",
	);
}

export async function programmeNotice(
	context: BaseContext,
	programme: OsWorkspaceResourceRow,
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>,
	input: unknown,
) {
	const parsed = requestSchema.safeParse(input);
	if (!parsed.success)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Review the programme and select known contacts",
		);
	const request = parsed.data;
	if (
		programme.providerId !== "tedix" ||
		programme.resourceType !== "output" ||
		!grants.some(
			(grant) =>
				grant.slot === request.contactsSlot &&
				grant.operations.includes("outputs.read"),
		)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Connect a programme and a private contacts sheet",
		);

	const db = coreQueryDb(context.env);
	const { organizationId, workspaceId } = programme;
	const outputId = programme.providerResourceId;
	const scope = { organizationId, workspaceId };
	const [workspace, page, links, [contactsSlot]] = await Promise.all([
		getOsWorkspace(db, scope),
		getOsOutputWithCurrentRevision(db, { ...scope, outputId }),
		listOsShareLinks(db, {
			organizationId,
			resourceType: "output",
			resourceId: outputId,
		}),
		listOsWorkspaceResources(db, {
			...scope,
			slots: [request.contactsSlot],
			status: "active",
			limit: 1,
		}),
	]);
	const now = new Date().toISOString();
	const link = links.find(
		(link) =>
			link.publicId &&
			link.createdByKind === "user" &&
			link.createdById === context.user?.sub &&
			link.access === "anyone_with_link" &&
			link.revisionMode === "living" &&
			isActive(link, now) &&
			!stoppedByPrivateWorkspace(link, workspace),
	);
	if (
		!workspace ||
		!page ||
		!link?.publicId ||
		page.output.workspaceId !== workspaceId ||
		page.output.status !== "active" ||
		parseDerivedAccessEnvelope(page.revision.accessEnvelope)?.sources.length !==
			0 ||
		!contactsSlot ||
		contactsSlot.providerId !== "tedix" ||
		contactsSlot.resourceType !== "output" ||
		contactsSlot.providerResourceId === outputId
	)
		unavailable();

	const roster = await getOsOutputWithCurrentRevision(db, {
		...scope,
		outputId: contactsSlot.providerResourceId,
	});
	if (
		!roster ||
		roster.output.workspaceId !== workspaceId ||
		roster.output.status !== "active" ||
		parseDerivedAccessEnvelope(roster.revision.accessEnvelope)?.sources
			.length !== 0
	)
		unavailable();

	const current = documentLines(page.revision.content);
	if (!current) unavailable();
	const url = (await shareUrlFor(context))(link.publicId);
	if (page.revision.revision < 2 || page.revision.createdAt <= link.createdAt)
		return { status: "unchanged" } as const;

	const review = {
		shareId: link.id,
		programmeRevision: page.revision.id,
		contactsRevision: roster.revision.id,
	};
	const contacts = contactsFromSheet(roster.revision.content);
	const text = noticeText(url);
	if (request.action === "review") {
		const previous = await readFullOutputRevision(db, {
			...scope,
			outputId,
			revision: page.revision.revision - 1,
		});
		const before =
			previous &&
			parseDerivedAccessEnvelope(previous.accessEnvelope)?.sources.length === 0
				? documentLines(previous.content)
				: null;
		return {
			status: "review",
			review,
			url,
			subject,
			text,
			before: before?.join("\n").slice(0, 3000) ?? null,
			after: current.join("\n").slice(0, 3000),
			contacts: [...contacts.values()],
		} as const;
	}

	if (
		request.review.shareId !== review.shareId ||
		request.review.programmeRevision !== review.programmeRevision ||
		request.review.contactsRevision !== review.contactsRevision
	)
		return { status: "changed" } as const;
	const recipients = new Set(request.emails);
	if (
		recipients.size !== request.emails.length ||
		[...recipients].some((email) => !contacts.has(email))
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose known people from the reviewed contacts",
		);

	// Local demo and unconfigured deployments never send real email.
	const env = context.env as typeof context.env & {
		TEDIX_LOCAL_DEMO_ENABLED?: string;
	};
	const sender = contactEmail.safeParse(env.SHARE_EMAIL_FROM);
	if (env.TEDIX_LOCAL_DEMO_ENABLED === "true" || !env.EMAIL || !sender.success)
		return { status: "disabled" } as const;

	const results = await Promise.all(
		[...recipients].map(async (email) => {
			const result = await sendTransactionalEmail(env, {
				from: { email: sender.data },
				to: [{ email }],
				subject,
				text,
			});
			return {
				email,
				status: result.ok ? ("sent" as const) : ("unconfirmed" as const),
			};
		}),
	);
	return { status: "results", results } as const;
}
