import { call } from "@orpc/server";
import {
	passageAt,
	passageTextOf,
} from "@tedix/api-contract/utils/text-passage";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import {
	getMembersByAnyUserId,
	listActiveMemberSubjects,
} from "@tedix/db/queries/member-reads";
import {
	listOsWorkspaceOrganizationMemberRoles,
	listTedixPeople,
} from "@tedix/db/queries/os-collaborators/people";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import { ORG_ROLE } from "@tedix/db/queries/os-workspace-access/graph";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { z } from "zod";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { queryDb } from "../rpc/routers/workspace-request-context";
import { getOsOutputWithCurrentRevision } from "./workspace-output-revisions";

const requestSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("people") }),
	z.strictObject({
		action: z.literal("ask"),
		userId: z.string().min(1).max(200),
		appName: z.string().trim().min(1).max(120),
	}),
]);

function denied(message: string): never {
	throw createError(ErrorCodes.FORBIDDEN, message);
}

/**
 * Who can be asked to sign off a bound document, and the Inbox notice for the
 * person whose turn it is. Only people who can already open the file are
 * listed: those with build access to its workspace. Nothing here grants access.
 */
export async function signoffCapability(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
	actorUserId: string,
	input: unknown,
) {
	const parsed = requestSchema.safeParse(input);
	if (!parsed.success)
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid sign-off request");
	if (resource.providerId !== "tedix" || resource.resourceType !== "output")
		denied("Slot is not an Output");
	const { organizationId, workspaceId } = resource;
	const db = queryDb(context);
	const [workspace, page] = await Promise.all([
		getOsWorkspace(db, { organizationId, workspaceId }),
		getOsOutputWithCurrentRevision(db, {
			organizationId,
			workspaceId,
			outputId: resource.providerResourceId,
		}),
	]);
	if (
		!workspace ||
		!page ||
		page.output.workspaceId !== workspaceId ||
		page.output.status !== "active" ||
		page.output.kind !== "document"
	)
		throw createError(ErrorCodes.NOT_FOUND, "Document unavailable");

	const access = await loadWorkspaceAccess(db, workspace, actorUserId, "user");
	const eligible = new Set(
		[...access.roles].flatMap(([id, role]) => (role === "build" ? [id] : [])),
	);
	if (workspace.visibility !== "private") {
		const members = await listActiveMemberSubjects(context.db, organizationId);
		const roles = await listOsWorkspaceOrganizationMemberRoles(db, {
			organizationId,
			userIds: members.map(({ subject }) => subject),
		});
		for (const { userId, role } of roles)
			if (ORG_ROLE[role] === "build") eligible.add(userId);
	}
	if (!eligible.has(actorUserId))
		denied("You can't open this document in its workspace");
	// `listTedixPeople` returns people only, so a tedi is never offered.
	const people = (await listTedixPeople(db, [...eligible]))
		.map(({ userId, name, email }) => ({
			id: userId,
			name: name?.trim() || email,
		}))
		.sort((a, b) => a.name.localeCompare(b.name));

	if (parsed.data.action === "people") {
		const { createdById, createdByKind } = page.output;
		const members = await getMembersByAnyUserId(context.db, organizationId, [
			...new Set([actorUserId, createdById]),
		]);
		const maker =
			createdByKind === "user" &&
			(createdById === actorUserId ||
				(members.get(createdById)?.userId !== undefined &&
					members.get(createdById)?.userId ===
						members.get(actorUserId)?.userId));
		return { people, mayStart: maker || access.canAdminister };
	}

	const { userId, appName } = parsed.data;
	const person = people.find(({ id }) => id === userId);
	if (!person) denied("That person can't open this document");
	const content = JSON.parse(page.revision.content) as {
		richText?: OsRichTextNode;
	};
	const text = content.richText ? passageTextOf(content.richText) : "";
	const first = text.split("\n").find((line) => line.trim());
	if (!first) return { asked: false };
	const from = text.indexOf(first);
	const name = `@${person.name}`;
	const { outputsAddComment } =
		await import("../rpc/routers/os-output-comments");
	await call(
		outputsAddComment,
		{
			outputId: page.output.id,
			body: `${name} it is your turn to sign off this version. Open “${appName}” in this workspace to approve it or ask for changes.`,
			passage: passageAt(text, from, from + Math.min(first.length, 200)),
			pickedMentions: [{ start: 0, end: name.length, userId }],
		},
		{ context },
	);
	return { asked: true };
}
