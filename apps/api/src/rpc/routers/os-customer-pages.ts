/**
 * One customer on one page. Every source is read through the procedure that
 * already serves it, with the caller's own context, so a file, task, chat or
 * message the caller may not open is never listed or counted.
 */
import { call, implement, ORPCError } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	CUSTOMER_PAGE_ENTRY,
	CustomerPageConfigSchema,
	type CustomerPage,
	type CustomerRecord,
} from "@tedix/api-contract/schemas/customer-page";
import { matchingChatSentence } from "@tedix/api-contract/utils/markdown-plain-text";
import {
	decideCustomerMatch,
	listCustomerMatches,
} from "@tedix/db/queries/os-workspaces/customer-matches";
import { listOsWorkApps } from "@tedix/db/queries/os-workspaces/work-apps";
import { listVisibleWorkItemIds } from "@tedix/db/queries/work-items/work-item-search";
import {
	resolveOsWorkspaceContentViewer,
	resolveOsWorkspaceViewer,
} from "../../services/os-workspace-visibility";
import { z } from "zod";
import {
	customerKey,
	type CustomerRow,
	namesCustomer,
	readCustomerRows,
	rowAddresses,
} from "../../services/customer-page";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { workspaceRuntime } from "../../services/workspace-runtime";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { outputsGet, outputsLibrary } from "./os-output-reads";
import { osWorkspaceProcedures } from "./os-workspace-library";
import { outboundRouter } from "./work-outbound";
import { listInboxProcedure } from "./work-interactions-inbox";
import { listOutboxProcedure } from "./work-interactions-outbox";
import {
	getManyProcedure,
	listProcedure,
	searchContentProcedure,
} from "./work-items/work-item-list";
import { mapGadgetRevision } from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));

/** Chats are searched workspace by workspace. */
const CHAT_WORKSPACES = 20;
const HITS = 25;

const ChatHitsSchema = z.array(
	z.object({
		id: z.string(),
		title: z.string().nullable(),
		updatedAt: z.string(),
		match: z.string().optional(),
		matchMessageId: z.string().optional(),
		matchCreatedAt: z.string().optional(),
	}),
);

type Found = Omit<CustomerRecord, "match"> & { linked: boolean };
type PageInput = {
	workspaceId: string;
	name?: string;
	sheetOutputId?: string;
	row?: number;
};

/** A source the caller may not read is left out and named, never an error. */
async function source<T>(
	notRead: string[],
	label: string,
	read: () => Promise<T>,
	empty: T,
): Promise<T> {
	try {
		return await read();
	} catch (error) {
		if (
			!(error instanceof ORPCError) ||
			!["FORBIDDEN", "NOT_FOUND", "SERVICE_UNAVAILABLE"].includes(error.code)
		)
			throw error;
		if (!notRead.includes(label)) notRead.push(label);
		return empty;
	}
}

async function configuredSheet(context: BaseContext, input: PageInput) {
	if (input.sheetOutputId) return input.sheetOutputId;
	const rows = await listOsWorkApps(
		queryDb(context),
		requireOrgId(context),
		await resolveOsWorkspaceViewer(context),
		5,
		{ workspaceId: input.workspaceId, entry: CUSTOMER_PAGE_ENTRY },
	);
	for (const { revision } of rows) {
		const config = CustomerPageConfigSchema.safeParse(
			mapGadgetRevision(revision).manifest.config,
		);
		if (config.success && config.data.sheetOutputId)
			return config.data.sheetOutputId;
	}
	return undefined;
}

async function readSheet(
	context: BaseContext,
	input: PageInput,
	notRead: string[],
) {
	const outputId = await configuredSheet(context, input);
	if (!outputId) return undefined;
	return source(
		notRead,
		"Customer sheet",
		async () => {
			const { output, currentRevision } = await call(
				outputsGet,
				{ outputId },
				{ context },
			);
			const content = currentRevision?.content;
			if (content?.kind !== "sheet") return undefined;
			return {
				output,
				revision: currentRevision,
				rows: readCustomerRows(content.workbook),
			};
		},
		undefined,
	);
}

async function files(
	context: BaseContext,
	name: string,
	linkedIds: readonly string[],
	sheetId: string | undefined,
): Promise<Found[]> {
	const { items } = await call(
		outputsLibrary,
		{ status: "active", search: name, limit: HITS },
		{ context },
	);
	const found = new Map<string, Found>();
	const add = (item: (typeof items)[number], linked: boolean) => {
		if (item.output.id === sheetId || item.preview.kind === "unavailable")
			return;
		found.set(item.output.id, {
			kind: "file",
			id: item.output.id,
			title: item.output.title,
			excerpt: item.match?.snippet ?? null,
			source: item.workspace ? `Files, ${item.workspace.name}` : "Files",
			at: item.currentRevision.createdAt,
			href: `/workspace/${item.output.workspaceId}?pane=workpiece&workpiece=output:${item.output.id}`,
			linked,
		});
	};
	for (const item of items) add(item, linkedIds.includes(item.output.id));
	// A linked file need not name the customer.
	for (const outputId of linkedIds) {
		if (found.has(outputId) || outputId === sheetId) continue;
		try {
			const { output, currentRevision } = await call(
				outputsGet,
				{ outputId },
				{ context },
			);
			found.set(output.id, {
				kind: "file",
				id: output.id,
				title: output.title,
				excerpt: null,
				source: "Files",
				at: currentRevision?.createdAt ?? output.updatedAt,
				href: `/workspace/${output.workspaceId}?pane=workpiece&workpiece=output:${output.id}`,
				linked: true,
			});
		} catch (error) {
			// Not a file, or one this caller may not open: say nothing about it.
			if (
				!(error instanceof ORPCError) ||
				!["FORBIDDEN", "NOT_FOUND"].includes(error.code)
			)
				throw error;
		}
	}
	return [...found.values()];
}

async function tasks(
	context: BaseContext,
	name: string,
	linkedIds: readonly string[],
): Promise<Found[]> {
	const [content, titled] = await Promise.all([
		call(searchContentProcedure, { query: name, limit: HITS }, { context }),
		call(listProcedure, { titleContains: name, limit: HITS }, { context }),
	]);
	const excerpts = new Map(
		content.map((hit) => [hit.workItemId, hit.snippet] as const),
	);
	const ids = [
		...new Set([
			...titled.data.map((item) => item.id),
			...excerpts.keys(),
			...linkedIds,
		]),
	].slice(0, 100);
	const items = await visibleTasks(context, ids);
	return items.map((item) => ({
		kind: "task" as const,
		id: item.id,
		title: item.title,
		excerpt: excerpts.get(item.id) ?? null,
		source: `Tasks, ${item.disposition.replaceAll("_", " ")}`,
		at: item.updatedAt ?? item.createdAt,
		href: `/work/items/${item.id}`,
		linked: linkedIds.includes(item.id.toLowerCase()),
	}));
}

/**
 * Tasks by id, without those filed in a workspace the caller cannot open. A
 * read by id does not check that; task search does.
 */
async function visibleTasks(context: BaseContext, ids: string[]) {
	const visible = await listVisibleWorkItemIds(queryDb(context), {
		orgId: requireOrgId(context),
		ids,
		viewer: await resolveOsWorkspaceContentViewer(context),
	});
	if (!visible.length) return [];
	const { items } = await call(getManyProcedure, { ids: visible }, { context });
	return items;
}

/** Messages sent through Tedix that were addressed to or name the customer. */
async function sentMessages(
	context: BaseContext,
	name: string,
	addresses: readonly string[],
): Promise<Found[]> {
	const drafts = await call(outboundRouter.list, { limit: 100 }, { context });
	const sent = drafts.flatMap((record) => {
		const { status, draft } = record.outbound;
		if (status !== "sent" && status !== "approved_manual") return [];
		const recipient = draft.recipient.toLowerCase();
		const linked = addresses.some((address) => recipient.includes(address));
		return linked ||
			namesCustomer(
				`${draft.recipient} ${draft.subject} ${draft.topic} ${draft.body}`,
				name,
			)
			? [{ record, linked }]
			: [];
	});
	const items = await visibleTasks(
		context,
		sent.slice(0, HITS).map(({ record }) => record.workItemId),
	);
	return sent.slice(0, HITS).flatMap(({ record, linked }) => {
		const item = items.find((row) => row.id === record.workItemId);
		if (!item) return [];
		const { draft, status } = record.outbound;
		return [
			{
				kind: "email" as const,
				id: record.workItemId,
				title: draft.subject || draft.topic,
				excerpt: draft.body.slice(0, 200),
				source: `${draft.channel} to ${draft.recipient}${status === "approved_manual" ? ", approved to send by hand" : ""}`,
				at: item.updatedAt ?? item.createdAt,
				href: `/work/items/${record.workItemId}`,
				linked,
			},
		];
	});
}

/** The same person-only lane as chat in Tedix OS, never a delegated agent read. */
async function chatMessages(
	context: BaseContext,
	name: string,
	notRead: string[],
): Promise<Found[]> {
	const runtime = workspaceRuntime(context.env);
	if (
		context.authType !== "user" ||
		context.browserAgentSeat ||
		context.oidcScopes ||
		!runtime
	) {
		notRead.push("Chat messages (only a signed-in person can read them)");
		return [];
	}
	const organizationId = requireOrgId(context);
	const { items, truncated } = await call(
		osWorkspaceProcedures.list,
		{ status: "active", limit: CHAT_WORKSPACES },
		{ context },
	);
	if (truncated) notRead.push("Chats in older workspaces");
	const found = await Promise.all(
		items.map(async (workspace) => {
			let actorId: string;
			try {
				({ callerId: actorId } = await requireWorkspaceCollaboratorAccess(
					context,
					workspace.id,
					"app.chat",
					{ collaborators: false },
				));
			} catch (error) {
				if (
					error instanceof ORPCError &&
					["NOT_FOUND", "FORBIDDEN"].includes(error.code)
				)
					return [];
				throw error;
			}
			const response = await runtime.fetch(
				new Request(
					`https://workspace.internal/workspaces/${workspace.id}/search?${new URLSearchParams({ search: name })}`,
					{
						headers: {
							"X-Workspace-Org": organizationId,
							"X-Workspace-Id": workspace.id,
							"X-Workspace-Actor-Id": actorId,
						},
					},
				),
			);
			if (response.status === 403) return [];
			if (!response.ok) {
				if (!notRead.includes("Some chats")) notRead.push("Some chats");
				return [];
			}
			return ChatHitsSchema.parse(await response.json()).flatMap((hit) =>
				hit.match && hit.matchMessageId
					? [
							{
								kind: "chat" as const,
								id: `${workspace.id}:${hit.id}`,
								title: hit.title ?? "Chat",
								excerpt: matchingChatSentence(hit.match, name) ?? hit.match,
								source: `Chat, ${workspace.name}`,
								at: hit.matchCreatedAt ?? hit.updatedAt,
								href: `/chat?${new URLSearchParams({
									conversation: `ws:${workspace.id}:${hit.id}`,
									message: hit.matchMessageId,
								})}`,
								linked: false,
							},
						]
					: [],
			);
		}),
	);
	return found.flat();
}

/** Open questions on those tasks that this caller was asked or asked. */
async function openQuestions(
	context: BaseContext,
	taskRecords: readonly CustomerRecord[],
): Promise<CustomerPage["questions"]> {
	if (!taskRecords.length) return [];
	const titles = new Map(taskRecords.map((task) => [task.id, task.title]));
	const input = { states: ["open" as const], limit: 50 };
	const [inbox, outbox] = await Promise.all([
		call(listInboxProcedure, input, { context }),
		call(listOutboxProcedure, input, { context }),
	]);
	const questions = new Map<string, CustomerPage["questions"][number]>();
	for (const { request } of [...inbox.data, ...outbox.data]) {
		const task = request.workItemId && titles.get(request.workItemId);
		if (!task) continue;
		questions.set(request.id, {
			id: request.id,
			title: request.subject,
			source: `Question on “${task}”`,
			at: request.requestedAt,
			href: `/work/items/${request.workItemId}`,
		});
	}
	return [...questions.values()];
}

async function assemble(
	context: BaseContext,
	input: PageInput,
): Promise<CustomerPage> {
	const workspace = await requireWorkspace(context, input.workspaceId);
	const notRead: string[] = [];
	const sheet = await readSheet(context, input, notRead);
	const row: CustomerRow | undefined = input.row
		? sheet?.rows.find((candidate) => candidate.row === input.row)
		: input.name
			? sheet?.rows.find(
					(candidate) =>
						customerKey(candidate.name) === customerKey(input.name!),
				)
			: undefined;
	const name = input.name ?? row?.name;
	const page: CustomerPage = {
		customers: (sheet?.rows ?? []).map(({ name, row }) => ({ name, row })),
		name: name ?? null,
		sheet: sheet
			? {
					outputId: sheet.output.id,
					title: sheet.output.title,
					row: row?.row ?? null,
					updatedAt: sheet.revision.createdAt,
					href: `/workspace/${sheet.output.workspaceId}?pane=workpiece&workpiece=output:${sheet.output.id}`,
				}
			: null,
		contact: row?.cells ?? [],
		records: [],
		questions: [],
		notRead,
	};
	if (!name) return page;
	const linked = row?.linkedIds ?? [];
	const found = (
		await Promise.all([
			source(
				notRead,
				"Files",
				() => files(context, name, linked, sheet?.output.id),
				[],
			),
			source(notRead, "Tasks", () => tasks(context, name, linked), []),
			source(
				notRead,
				"Sent messages",
				() => sentMessages(context, name, rowAddresses(row)),
				[],
			),
			source(
				notRead,
				"Chat messages",
				() => chatMessages(context, name, notRead),
				[],
			),
		])
	).flat();
	const decisions = new Map(
		(
			await listCustomerMatches(queryDb(context), {
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
				customerKey: customerKey(name),
			})
		).map((match) => [`${match.recordKind}:${match.recordId}`, match.decision]),
	);
	page.records = found
		.flatMap(({ linked, ...record }): CustomerRecord[] => {
			if (linked) return [{ ...record, match: "linked" }];
			const decision = decisions.get(`${record.kind}:${record.id}`);
			return decision === "removed"
				? []
				: [{ ...record, match: decision ?? "possible" }];
		})
		.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
	page.questions = await source(
		notRead,
		"Open questions",
		() =>
			openQuestions(
				context,
				page.records.filter((record) => record.kind === "task"),
			),
		[],
	);
	return page;
}

const get = authed
	.use(AUTHZ.osRead)
	.customerPages.get.handler(({ context, input }) => assemble(context, input));

const decide = authed
	.use(AUTHZ.osAuthor)
	.customerPages.decide.handler(async ({ context, input }) => {
		const { kind, id, decision, ...page } = input;
		// Only a match this caller can see on the page can be decided.
		const current = await assemble(context, page);
		const record = current.records.find(
			(candidate) => candidate.kind === kind && candidate.id === id,
		);
		const workspace = await requireWorkspace(context, input.workspaceId);
		if (!record || record.match === "linked") {
			if (record) return { decision: "confirmed" as const };
			const stored = (
				await listCustomerMatches(queryDb(context), {
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
					customerKey: customerKey(input.name),
				})
			).find((match) => match.recordKind === kind && match.recordId === id);
			// Already removed: the first decision stands.
			if (stored) return { decision: stored.decision };
			throw createError(
				ErrorCodes.NOT_FOUND,
				"That record is not a possible match for this customer.",
			);
		}
		const creator = resolveCreator(context);
		return {
			decision: await decideCustomerMatch(
				queryDb(context),
				{
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
					customerKey: customerKey(input.name),
				},
				{
					recordKind: kind,
					recordId: id,
					decision,
					decidedByKind: creator.kind,
					decidedById: creator.id,
					decidedAt: new Date().toISOString(),
				},
			),
		};
	});

export const customerPageProcedures = { get, decide };
