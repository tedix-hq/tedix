import { call } from "@orpc/server";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { getMembersByAnyUserId } from "@tedix/db/queries/member-reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { resolveOsWorkspacePrincipal } from "../../services/os-workspace-visibility";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { readVisibleOutputRevision } from "./os-output-access";
import { getManyProcedure, listProcedure } from "./work-items/work-item-list";
import { requireOutput } from "./workspace-guards";

const OPEN_ACTIONS = "Open actions";
const WORK_LINK =
	/^\/work\/items\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

function text(value: string, href?: string): OsRichTextNode {
	return {
		type: "text",
		text: value,
		...(href && { marks: [{ type: "link", attrs: { href } }] }),
	};
}

function heading(value: string): OsRichTextNode {
	return { type: "heading", attrs: { level: 2 }, content: [text(value)] };
}

function carriedWorkIds(nodes: OsRichTextNode[]): string[] {
	const headingIndex = nodes.findIndex(
		(node) =>
			node.type === "heading" &&
			node.content?.map((child) => child.text).join("") === OPEN_ACTIONS,
	);
	if (headingIndex < 0) return [];
	const ids = new Set<string>();
	for (const item of nodes.slice(headingIndex + 1)) {
		if (item.type === "heading") break;
		for (const word of item.content ?? []) {
			const href = word.marks?.find((mark) => mark.type === "link")?.attrs
				?.href;
			const id = typeof href === "string" && WORK_LINK.exec(href)?.[1];
			if (id) ids.add(id.toLowerCase());
		}
	}
	return [...ids];
}

function agendaContent(
	prior: { id: string; title: string },
	items: readonly { id: string; title: string; owner: string; date: string }[],
) {
	return {
		kind: "document" as const,
		parseMarkdown: false as const,
		blocks: [],
		richText: {
			type: "doc" as const,
			content: [
				{
					type: "paragraph",
					content: [
						text("Previous notes: "),
						text(prior.title, `/outputs/${prior.id}`),
					],
				},
				heading(OPEN_ACTIONS),
				...(items.length
					? items.map((item) => ({
							type: "paragraph",
							content: [
								text(item.title, `/work/items/${item.id}`),
								text(` · ${item.owner} · ${item.date}`),
							],
						}))
					: [{ type: "paragraph", content: [text("No open actions.")] }]),
				heading("Discussion"),
				{ type: "paragraph" },
			],
		},
	};
}

export async function draftMeetingAgenda(
	context: BaseContext,
	{ workspaceId, outputId }: { workspaceId: string; outputId: string },
) {
	const prior = await requireOutput(context, outputId, undefined, workspaceId);
	const orgId = prior.organizationId;
	const principal = await resolveOsWorkspacePrincipal(context);
	if (
		principal &&
		(await readWorkspaceRuntimeRole(
			context.db,
			{ organizationId: orgId, workspaceId },
			principal,
		)) !== "build"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"You need build access to draft the agenda.",
		);
	const revision = await readVisibleOutputRevision(context, prior);
	if (
		prior.status !== "active" ||
		revision.content.kind !== "document" ||
		revision.content.file
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose an active Doc for the previous meeting notes.",
		);

	const scope = { context };
	const excludedProject = await excludedAgentReviewProjectId(context, orgId);
	const items = new Map<string, WorkItem>();
	const add = (rows: WorkItem[]) => {
		for (const item of rows) {
			// A task filed under a project can have no workspace of its own.
			if (
				item.disposition === "accepted" &&
				(!excludedProject || item.projectId !== excludedProject) &&
				(!item.workspaceId || item.workspaceId === workspaceId)
			)
				items.set(item.id, item);
		}
	};
	const inherited = carriedWorkIds(revision.content.richText?.content ?? []);
	for (let offset = 0; offset < inherited.length; offset += 50) {
		const page = await call(
			getManyProcedure,
			{ ids: inherited.slice(offset, offset + 50) },
			scope,
		);
		add(page.items);
	}
	for (let offset = 0; ;) {
		const page = await call(
			listProcedure,
			{
				sourceDocumentId: outputId,
				disposition: "accepted",
				limit: 100,
				offset,
			},
			scope,
		);
		add(page.data);
		if (!page.pagination.hasMore || !page.data.length) break;
		offset += page.data.length;
	}

	const owners = (type: WorkItem["accountableOwnerType"]) => [
		...new Set(
			[...items.values()].flatMap((item) =>
				item.accountableOwnerType === type && item.accountableOwnerId
					? [item.accountableOwnerId]
					: [],
			),
		),
	];
	const [members, tedis] = await Promise.all([
		getMembersByAnyUserId(context.db, orgId, owners("user")),
		Promise.all(
			owners("tedi").map(async (id) => {
				const tedi = await getTediByIdForOrganization(context.db, id, orgId);
				return [id, tedi?.displayName || tedi?.name] as const;
			}),
		).then((names) => new Map(names)),
	]);
	const rows = [...items.values()].map((item) => {
		const id = item.accountableOwnerId;
		const name = !id
			? "Unassigned"
			: item.accountableOwnerType === "user"
				? members.get(id)?.name
				: item.accountableOwnerType === "tedi"
					? tedis.get(id)
					: undefined;
		return {
			id: item.id,
			title: item.title,
			owner: name || "Owner unavailable",
			date: item.dueDate
				? `Due ${item.dueDate}`
				: item.deadline
					? `Deadline ${item.deadline}`
					: "No due date",
		};
	});
	return {
		content: agendaContent(prior, rows),
		folderPath: prior.folderPath,
		accessEnvelope:
			revision.accessEnvelope && JSON.stringify(revision.accessEnvelope),
	};
}
