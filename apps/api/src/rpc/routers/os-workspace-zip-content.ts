import { ORPCError } from "@orpc/server";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { listOsWorkspaceLinkedWorkProjects } from "@tedix/db/queries/os-workspaces/projects";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";
import {
	hasRequiredScope,
	projectWorkResponseForReader,
} from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { workspaceTaskIntentPrefix } from "@tedix/api-contract/utils/workspace-task-intent";
import { queryDb } from "./workspace-request-context";

const encoder = new TextEncoder();

function csvRow(values: (string | null)[]) {
	return encoder.encode(
		`${values
			.map((value) => {
				const text = value ?? "";
				// Opening a task in a spreadsheet must not run text as a formula.
				const safe = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(text)
					? `'${text}`
					: text;
				return `"${safe.replaceAll('"', '""')}"`;
			})
			.join(",")}\r\n`,
	);
}

export async function workspaceTasksCsv(
	context: BaseContext,
	workspace: OsWorkspaceRow,
	maxBytes: number,
) {
	if (
		context.authType !== "user" ||
		context.browserAgentSeat ||
		!hasRequiredScope(context, "mcp:work.read")
	)
		return null;
	const db = queryDb(context);
	const orgId = workspace.organizationId;
	const [linked, excludeProjectId] = await Promise.all([
		listOsWorkspaceLinkedWorkProjects(db, {
			organizationId: orgId,
			workspaceId: workspace.id,
		}),
		excludedAgentReviewProjectId(context, orgId),
	]);
	const scopes = [
		{ sourceIntentPrefix: workspaceTaskIntentPrefix(workspace.id) },
		...linked
			.filter(({ id }) => id !== excludeProjectId)
			.map(({ id }) => ({ projectId: id })),
	];
	const chunks = [
		csvRow([
			"ID",
			"Title",
			"Description",
			"Status",
			"Kind",
			"Priority",
			"Due date",
			"Updated at",
		]),
	];
	let size = chunks[0]!.byteLength;
	const seen = new Set<string>();
	let truncated = false;
	scopes: for (const scope of scopes) {
		let offset = 0;
		let more = true;
		while (more) {
			const { data, total } = await listWorkItemsPage(db, {
				orgId,
				excludeProjectId,
				...scope,
				offset,
				limit: 100,
			});
			for (const item of data) {
				if (seen.has(item.id)) continue;
				const task = projectWorkResponseForReader(context, {
					title: item.title,
					description: item.description,
				});
				const row = csvRow([
					item.id,
					task.title,
					task.description,
					item.disposition,
					item.workKind,
					item.priority,
					item.dueDate,
					item.updatedAt ?? item.createdAt,
				]);
				if (size + row.byteLength > maxBytes) {
					truncated = true;
					break scopes;
				}
				seen.add(item.id);
				chunks.push(row);
				size += row.byteLength;
			}
			offset += data.length;
			more = data.length > 0 && offset < total;
		}
	}
	if (!seen.size) return { bytes: null, truncated };
	const bytes = new Uint8Array(size);
	let position = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, position);
		position += chunk.byteLength;
	}
	return { bytes, truncated };
}

export async function* workspaceChatMarkdown(
	context: BaseContext,
	workspace: OsWorkspaceRow,
) {
	// This is the same person-only lane as OS chat, not a delegated agent read.
	if (
		context.authType !== "user" ||
		context.browserAgentSeat ||
		context.oidcScopes
	)
		return;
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
			return;
		throw error;
	}
	const runtime = requireWorkspaceRuntime(context.env);
	const get = (params: Record<string, string>) =>
		runtime.fetch(
			new Request(
				`https://workspace.internal/internal/chat-export?${new URLSearchParams(params)}`,
				{
					headers: {
						"X-Workspace-Org": workspace.organizationId,
						"X-Workspace-Id": workspace.id,
						"X-Workspace-Actor-Id": actorId,
					},
				},
			),
		);
	let after: string | null = "";
	while (after !== null) {
		const response = await get({ after });
		if (response.status === 403) return;
		if (!response.ok)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Could not read workspace chats.",
			);
		const page = await response.json<{
			chats: { id: string; title: string | null }[];
			next: string | null;
		}>();
		for (const { id, title } of page.chats) {
			yield async (maxBytes: number) => {
				const chat = await get({ id, bytes: String(maxBytes) });
				if (chat.status === 403 || chat.status === 404) return null;
				if (chat.status === 413) return { tooLarge: true } as const;
				if (!chat.ok)
					throw createError(
						ErrorCodes.SERVICE_UNAVAILABLE,
						"Could not read a workspace chat.",
					);
				return {
					name: `${title?.trim() || "Chat"}.md`,
					bytes: new Uint8Array(await chat.arrayBuffer()),
				};
			};
		}
		after = page.next;
	}
}
