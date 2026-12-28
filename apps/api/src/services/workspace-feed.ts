/**
 * Workspace change feed, core side.
 *
 * Producer: the core API still writes outputs today, so after each output
 * write it appends to the core-side ledger and sends the event through the
 * automation-events queue, exactly as a workspace object will through
 * `packages/workspace-feed/src/feed.ts`. When the workspace object owns the write
 * path this producer goes away; the consumer and projections stay.
 *
 * Consumer: `handleWorkspaceChangeMessage` applies one queue message to the
 * projections and answers "ack" or "retry" for the automation-events loop.
 */

import {
	type WorkspaceChangeEvent,
	type WorkspaceChangeInput,
	organizationFeedScope,
} from "@tedix/api-contract/schemas/workspace-feed";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { appendWorkspaceFeedLedger } from "@tedix/db/queries/workspace-feed/ledger";
import { type DbQueryClient } from "@tedix/db/query-client";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import { createWorkspaceFeedConsumer } from "@tedix/workspace-feed/consumer";
import {
	WORKSPACE_CHANGE_EXCERPT_MAX,
	parseWorkspaceChangeMessage,
	toWorkspaceChangeMessage,
} from "@tedix/workspace-feed/event";

/** The feed scope an output belongs to. */
export function outputFeedScope(
	output: Pick<OsOutputRow, "organizationId" | "workspaceId">,
): string {
	return output.workspaceId ?? organizationFeedScope(output.organizationId);
}

/** Reuse the writer's validated JSON; bound both traversal and string work. */
export function excerptFromValue(parsed: unknown): string {
	const parts: string[] = [];
	let length = 0;
	let remaining = 2_048;
	const full = () => length >= WORKSPACE_CHANGE_EXCERPT_MAX || remaining <= 0;
	const visit = (value: unknown, depth: number): void => {
		if (full()) return;
		remaining--;
		if (depth > 64) return;
		if (typeof value === "string") {
			const text = value
				.slice(0, WORKSPACE_CHANGE_EXCERPT_MAX * 2)
				.replace(/\s+/g, " ")
				.trim();
			if (!text || /^[0-9a-f-]{36}$/i.test(text)) return;
			parts.push(text.slice(0, WORKSPACE_CHANGE_EXCERPT_MAX - length));
			length += parts.at(-1)!.length + 1;
			return;
		}
		if (Array.isArray(value)) {
			for (let index = 0; index < value.length && !full(); index++)
				visit(value[index], depth + 1);
			return;
		}
		if (value && typeof value === "object") {
			for (const key in value) {
				if (full()) break;
				remaining--;
				if (
					!Object.hasOwn(value, key) ||
					key === "kind" ||
					key === "type" ||
					key === "id"
				)
					continue;
				visit((value as Record<string, unknown>)[key], depth + 1);
			}
		}
	};
	visit(parsed, 0);
	return parts.join(" ").slice(0, WORKSPACE_CHANGE_EXCERPT_MAX);
}

/** The change a rename, move, archive or restore produces: same revision, new metadata. */
export function outputMetadataChange(
	output: OsOutputRow,
	current: Pick<OsOutputRevisionRow, "id" | "revision">,
	actor: WorkspaceChangeInput["actor"],
	at = new Date().toISOString(),
): WorkspaceChangeInput {
	return {
		workspaceId: outputFeedScope(output),
		organizationId: output.organizationId,
		kind: "output",
		id: output.id,
		revision: current.revision,
		actor,
		changeRecordId: current.id,
		at,
		summary: {
			title: output.title,
			outputKind: output.kind,
			status: output.status,
			description: `${output.status === "archived" ? "Archived" : "Updated"} ${output.title}`,
		},
	};
}

export interface WorkspaceFeedPublisher {
	/** The client the write used, so ledger and projection land in the same database. */
	db: DbQueryClient;
	/** The automation-events queue; absent in tests and minimal installs. */
	queue?: Pick<Queue, "send"> | null;
}

/**
 * Append to the core ledger, project, and send.
 *
 * The core writer sits next to the projection tables, so it applies the
 * event in-process right after the ledger append: org-level views see the
 * change before this call returns, with or without a queue consumer (local
 * runs have none). The event still travels the queue so the same consumer
 * path a workspace object uses is exercised; the consumer acknowledges the
 * already-applied seq without effect.
 */
export async function publishWorkspaceChange(
	publisher: WorkspaceFeedPublisher,
	input: WorkspaceChangeInput,
): Promise<WorkspaceChangeEvent> {
	const event = await appendWorkspaceFeedLedger(publisher.db, input);
	await createWorkspaceFeedConsumer({ db: publisher.db }).applyEvents([event]);
	if (publisher.queue) {
		await publisher.queue.send(toWorkspaceChangeMessage(event), {
			contentType: "json",
		});
	}
	return event;
}

/**
 * Publish and project before the write returns, so a read that follows the
 * write already sees it. A feed failure is logged, never raised: the
 * projection is rebuildable from the ledger, the write it describes is not.
 */
export async function publishWorkspaceChangeSafely(
	publisher: WorkspaceFeedPublisher,
	input: WorkspaceChangeInput,
): Promise<void> {
	try {
		await publishWorkspaceChange(publisher, input);
	} catch (error) {
		console.warn("[workspace-feed] publish failed", {
			workspaceId: input.workspaceId,
			kind: input.kind,
			id: input.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Apply one `workspace_change` queue message. Poison acks; a gap or failure retries. */
export async function handleWorkspaceChangeMessage(
	env: Pick<CloudflareEnv, "CORE_STORE">,
	body: unknown,
): Promise<"ack" | "retry"> {
	const message = parseWorkspaceChangeMessage(body);
	if (!message) return "ack";
	const consumer = createWorkspaceFeedConsumer({
		db: coreQueryDb(env),
		log: (text, detail) => console.warn(text, detail),
	});
	let outcome: "ack" | "retry" = "retry";
	await consumer.consume([
		{
			body,
			ack: () => {
				outcome = "ack";
			},
			retry: () => {
				outcome = "retry";
			},
		},
	]);
	return outcome;
}
