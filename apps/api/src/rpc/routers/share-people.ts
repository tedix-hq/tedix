import { call } from "@orpc/server";
import type { OsShareResourceType } from "@tedix/api-contract/schemas/os-share-links";
import { isInOutputFolder } from "@tedix/api-contract/utils/os-output-folder";
import { searchOrganizationPeople } from "@tedix/db/queries/os-collaborators/people";
import { listOsShareLinkInvitees } from "@tedix/db/queries/os-share-guests";
import { listOsShareLinks } from "@tedix/db/queries/os-shares";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import type {
	OsShareLinkInviteeRow,
	OsShareLinkRow,
} from "@tedix/db/schema/os-shares";
import {
	isActive,
	stoppedByPrivateWorkspace,
} from "../../lib/os-share-guest-access";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { inviteesAdd, inviteesRemove } from "./share-invitees";
import { requireAudience, requireResource } from "./share-link-guards";
import {
	audienceOs,
	queryDb,
	shareLinkTitle,
	shareUrlFor,
	mapShareLink,
} from "./share-link-shared";
import { sharesCreate } from "./share-link-writes";

/** More matches than this and the name says too little to choose from. */
const PEOPLE_LIMIT = 50;
const PEOPLE_SHOWN = 10;

type Person = { name: string | null; email: string | null };
type Target = {
	resourceType: "output" | "gadget" | "folder";
	resourceId: string;
	folderPath?: string;
};

const words = (text: string) =>
	` ${text
		.toLowerCase()
		.split(/[\s@._-]+/)
		.filter(Boolean)
		.join(" ")} `;

/**
 * The one person meant, or everyone it could be. A full email address or a
 * full name decides; otherwise the words must match exactly one person whole,
 * so "Ann" never quietly becomes Joanna or Anna.
 */
export function matchPerson<T extends Person>(
	people: readonly T[],
	asked: string,
): { one: T } | { many: T[] } {
	const text = asked.trim().toLowerCase();
	for (const field of ["email", "name"] as const) {
		const same = people.filter((row) => row[field]?.toLowerCase() === text);
		if (same.length === 1) return { one: same[0]! };
		if (same.length) return { many: same };
	}
	const near = people.filter(({ name, email }) =>
		`${name ?? ""} ${email ?? ""}`.toLowerCase().includes(text),
	);
	const whole = near.filter(({ name, email }) =>
		`${words(name ?? "")}|${words(email?.split("@")[0] ?? "")}`.includes(
			words(asked),
		),
	);
	return whole.length === 1 ? { one: whole[0]! } : { many: near };
}

const whichPerson = (people: readonly Person[]) => ({
	status: "which_person" as const,
	people: people
		.slice(0, PEOPLE_SHOWN)
		.map(({ name, email }) => ({ name, email: email ?? "" })),
});

/** The target, checked against the caller, with every link that opens it now. */
async function requireShared(context: BaseContext, input: Target) {
	const { resource, isPrivate } = await requireResource(
		context,
		input.resourceType,
		input.resourceId,
		input.folderPath,
	);
	const workspaceId =
		"workspaceId" in resource ? resource.workspaceId : resource.id;
	await requireAudience(context, isPrivate, async () => workspaceId);
	const now = new Date().toISOString();
	const linksOf = async (
		resourceType: OsShareResourceType,
		resourceId: string,
	) =>
		(
			await listOsShareLinks(queryDb(context), {
				organizationId: resource.organizationId,
				resourceType,
				resourceId,
			})
		).filter(
			(row) =>
				isActive(row, now) &&
				!(
					isPrivate && stoppedByPrivateWorkspace(row, { visibility: "private" })
				),
		);
	const links = (await linksOf(input.resourceType, resource.id)).filter(
		(row) => row.folderPath === (input.folderPath ?? null),
	);
	return { resource, workspaceId, links, linksOf };
}

/** Look up a recipient after the caller's sharing authority has been checked. */
export async function findShareRecipient(context: BaseContext, person: string) {
	const found = (
		await searchOrganizationPeople(queryDb(context), {
			organizationId: requireOrgId(context),
			query: person,
			limit: PEOPLE_LIMIT,
		})
	).filter((row) => row.principalKind === "user");
	const match = matchPerson(found, person);
	if ("many" in match && !match.many.length)
		throw createError(
			ErrorCodes.NOT_FOUND,
			`Nobody in your organization matches "${person}". To invite someone from outside, a person adds their email in the Share dialog.`,
		);
	return match;
}

export const sharePeopleAdd = audienceOs.shares.people.add.handler(
	async ({ input, context }) => {
		const { person, fileRole, note, ...target } = input;
		const { links } = await requireShared(context, target);
		const match = await findShareRecipient(context, person);
		if ("many" in match) return whichPerson(match.many);
		// The newest link for invited people that follows later saves, as the
		// Share dialog makes it.
		const known = links.find(
			(row) => row.access === "invited" && row.revisionMode === "living",
		);
		const share = known
			? mapShareLink(
					known,
					await shareUrlFor(context),
					await shareLinkTitle(context, known),
				)
			: (
					await call(
						sharesCreate,
						{
							...target,
							access: "invited",
							role: target.resourceType === "gadget" ? "use" : "viewer",
						},
						{ context },
					)
				).share;
		const { invitee } = await call(
			inviteesAdd,
			{
				shareId: share.id,
				email: match.one.email,
				note,
				...(fileRole && { fileRole }),
			},
			{ context },
		);
		return {
			status: "added" as const,
			shareId: share.id,
			url: share.url,
			invitee,
		};
	},
);

/** The people each of these links admits by name. */
async function inviteesOf(
	context: BaseContext,
	links: readonly OsShareLinkRow[],
): Promise<OsShareLinkInviteeRow[]> {
	const lists = await Promise.all(
		links
			.filter((row) => row.access === "invited")
			.map((row) =>
				listOsShareLinkInvitees(queryDb(context), {
					organizationId: row.organizationId,
					shareLinkId: row.id,
				}),
			),
	);
	return lists.flat();
}

export const sharePeopleRemove = audienceOs.shares.people.remove.handler(
	async ({ input, context }) => {
		const { person, ...target } = input;
		const { resource, workspaceId, links, linksOf } = await requireShared(
			context,
			target,
		);
		const rows = await inviteesOf(context, links);
		const same = (a: Person & { userId: string | null }) => (b: typeof a) =>
			(a.userId !== null && a.userId === b.userId) ||
			(a.email !== null && a.email === b.email);
		const match = matchPerson(
			rows.filter((row, index) => rows.findIndex(same(row)) === index),
			person,
		);
		if ("many" in match) {
			if (match.many.length) return whichPerson(match.many);
			throw createError(
				ErrorCodes.NOT_FOUND,
				`Nobody invited here by name matches "${person}". They may have access through the workspace or a shared folder.`,
			);
		}
		const { one } = match;
		for (const row of rows.filter(same(one)))
			await call(
				inviteesRemove,
				{ shareId: row.shareLinkId, inviteeId: row.id },
				{ context },
			);
		const folderPath =
			input.folderPath ??
			("folderPath" in resource ? resource.folderPath : null);
		const folders =
			workspaceId && folderPath
				? (await linksOf("folder", workspaceId)).filter(
						(row) =>
							row.folderPath !== input.folderPath &&
							isInOutputFolder(folderPath, row.folderPath),
					)
				: [];
		return {
			status: "removed" as const,
			name: one.name,
			email: one.email,
			stillOpensThrough: [
				...(one.userId &&
				workspaceId &&
				(await readWorkspaceSessionRole(
					queryDb(context),
					workspaceId,
					one.userId,
				))
					? (["workspace"] as const)
					: []),
				...((await inviteesOf(context, folders)).some(same(one))
					? (["folder"] as const)
					: []),
				...(links.some((row) => row.access !== "invited")
					? (["link"] as const)
					: []),
			],
		};
	},
);
