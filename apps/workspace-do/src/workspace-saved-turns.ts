/**
 * Counts chats whose saved turn no longer parses. Read-only: a chat ends such
 * a turn itself, at its next wake or message.
 */
import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";
import { workspacePiFacet } from "./workspace-pi-alarm";
import { piCheckpointKeys, piCheckpointState } from "./workspace-pi-checkpoint";
import type { WorkspaceRpc } from "./workspace-rpc";

/** The first chat turn that was saved this way began on this day. */
const SAVED_TURNS_SINCE = "2026-12-24";
/** Each chat is an object of its own, so only a few open at a time. */
const CHATS_PER_PAGE = 20;
/** Leaves room for one more page before the caller stops waiting. */
const COUNT_BUDGET_MS = 3_000;

export interface SavedTurnCounts {
	/** Chats with a turn since turns are saved. */
	chats: number;
	/** Turns saved by those chats and, while they run, by the workspace. */
	savedTurns: number;
	unreadable: number;
	/** Of those, turns that are still shown as running. */
	unreadableRunning: number;
	/** Chats that did not answer; nothing is known about their turn. */
	unavailable: number;
}

const NONE: SavedTurnCounts = {
	chats: 0,
	savedTurns: 0,
	unreadable: 0,
	unreadableRunning: 0,
	unavailable: 0,
};

/** One page of a workspace's chats, behind the chat `after`. */
export async function countWorkspaceSavedTurns(
	ctx: DurableObjectState,
	after = "",
): Promise<{ counts: SavedTurnCounts; next?: string }> {
	const { sql } = ctx.storage;
	const counts = { ...NONE };
	const running = (where: string, value: string) =>
		sql
			.exec(
				`SELECT 1 FROM turns WHERE ${where} = ? AND status = 'running' LIMIT 1`,
				value,
			)
			.toArray().length > 0;
	const add = (state: string, isRunning: () => boolean) => {
		if (state === "none") return;
		counts.savedTurns++;
		if (state !== "unreadable") return;
		counts.unreadable++;
		if (isRunning()) counts.unreadableRunning++;
	};
	if (!after)
		for (const key of piCheckpointKeys(ctx.storage))
			add(piCheckpointState(ctx.storage, key), () =>
				running("turn_id", key.slice(key.indexOf(":") + 1)),
			);
	const chats = sql
		.exec<{ id: string }>(
			`SELECT id FROM conversations WHERE id > ? AND EXISTS (
				SELECT 1 FROM turns WHERE conversation_id = conversations.id AND started_at >= ?
			) ORDER BY id LIMIT ?`,
			after,
			SAVED_TURNS_SINCE,
			CHATS_PER_PAGE,
		)
		.toArray();
	const states = await Promise.all(
		chats.map(({ id }) =>
			Promise.resolve(workspacePiFacet(ctx, id).savedTurnState()).catch(
				() => null,
			),
		),
	);
	for (const [at, state] of states.entries()) {
		counts.chats++;
		if (state === null) counts.unavailable++;
		else add(state, () => running("conversation_id", chats[at]!.id));
	}
	return {
		counts,
		...(chats.length === CHATS_PER_PAGE && { next: chats.at(-1)!.id }),
	};
}

export interface SavedTurnPage {
	counts: SavedTurnCounts;
	storesRead: number;
	storesUnavailable: number;
	/** The store that is not read to its end yet, and the chat to go on from. */
	next?: { objectId: string; after: string };
}

/** Most of the time goes to waking a store, so several wake together. */
const STORES_AT_ONCE = 25;

/** The same in each of these workspaces, reported in the order given. */
export async function countSavedTurns(
	env: WorkspaceEnv,
	objectIds: string[],
	after = "",
): Promise<SavedTurnPage> {
	const deadline = Date.now() + COUNT_BUDGET_MS;
	const namespace = durableObjectNamespace(env.WORKSPACE, env);
	const page: SavedTurnPage = {
		counts: { ...NONE },
		storesRead: 0,
		storesUnavailable: 0,
	};
	const read = async (objectId: string, from: string) => {
		try {
			const store = namespace.get(
				durableObjectIdFromString(env.WORKSPACE, env, objectId),
			) as unknown as WorkspaceRpc;
			return await store.savedTurnCounts(from);
		} catch {
			return null;
		}
	};
	for (let start = 0; start < objectIds.length; start += STORES_AT_ONCE) {
		const group = objectIds.slice(start, start + STORES_AT_ONCE);
		if (Date.now() > deadline)
			return { ...page, next: { objectId: group[0]!, after: "" } };
		const first = await Promise.all(
			group.map((id, at) => read(id, start + at === 0 ? after : "")),
		);
		for (const [at, objectId] of group.entries()) {
			let part = first[at] ?? null;
			while (part) {
				for (const key of Object.keys(part.counts) as (keyof SavedTurnCounts)[])
					page.counts[key] += part.counts[key];
				if (part.next === undefined) break;
				// The stores behind this one are not counted yet; they are read again.
				if (Date.now() > deadline)
					return { ...page, next: { objectId, after: part.next } };
				part = await read(objectId, part.next);
			}
			if (part) page.storesRead++;
			else page.storesUnavailable++;
		}
	}
	return page;
}
