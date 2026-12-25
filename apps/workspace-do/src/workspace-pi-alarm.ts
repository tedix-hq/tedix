import { type WorkspaceEnv, type WorkspaceScope } from "./env";
import type { WorkspacePiFacet } from "./workspace-pi-facet";

const workspaceDeadline = "workspace-alarm-deadline";
const facetDeadline = "workspace-pi-deadline:";
export const piApprovalKey = (turnId: string) =>
	`workspace-pi-approval:${turnId}`;
export type PiApprovalWait = {
	approvalId: string;
	taskId: number;
	signalKey: string;
};
/** `yieldedReply`: the turn stopped waiting so that a newer message gets answered. */
export type PiApprovalRegistration = PiApprovalWait & {
	pending: boolean;
	yieldedReply?: string;
};
const WAKE_RETRY_MS = 30_000;

export function workspacePiFacet(
	ctx: DurableObjectState,
	conversationId: string,
) {
	return ctx.facets.get(`pi:${conversationId}`, () => ({
		class: ctx.exports.WorkspacePiFacet,
	})) as unknown as Pick<
		WorkspacePiFacet,
		"run" | "drive" | "stop" | "notifyApproval"
	>;
}

/**
 * Restart one chat's object. Its storage stays, other chats and the workspace
 * object keep running, and the workspace resumes the turn the chat had open.
 */
export function restartWorkspacePiFacet(
	ctx: DurableObjectState,
	conversationId: string,
) {
	ctx.facets.abort(
		`pi:${conversationId}`,
		new Error("Test chat restarted by its check"),
	);
}

/**
 * Delete a chat's object with its storage and its next wake. A wake that stayed
 * would open the chat's object again, with an empty store.
 */
export function deleteWorkspacePiFacet(
	ctx: DurableObjectState,
	conversationId: string,
) {
	ctx.facets.delete(`pi:${conversationId}`);
	ctx.storage.kv.delete(facetDeadline + conversationId);
}

/** Wake a parked turn so it reads the decision, or a message sent meanwhile. */
export function wakeParkedPiTurn(
	ctx: DurableObjectState,
	conversationId: string,
	turnId: string,
	wait: PiApprovalWait,
) {
	ctx.waitUntil(
		Promise.resolve(
			workspacePiFacet(ctx, conversationId).notifyApproval(turnId, wait),
		).catch(() => {
			// Pi's durable deadline reads the same state if this delivery is lost.
		}),
	);
}

/**
 * An alarm that no saved deadline explains, or null. Alarms armed before
 * deadlines were saved look like this. So does a chat wake that was moved or
 * cancelled, until its alarm next fires.
 */
export async function unrecordedAlarm(
	storage: DurableObjectStorage,
): Promise<number | null> {
	const armed = await storage.getAlarm();
	if (armed === null || storage.kv.get(workspaceDeadline) !== undefined)
		return null;
	for (const [, due] of storage.kv.list<number>({ prefix: facetDeadline }))
		if (due === armed) return null;
	return armed;
}

export function createWorkspaceAlarmDeadlines(
	ctx: DurableObjectState,
	env: WorkspaceEnv,
) {
	const pending = new Set<string>();

	function setDeadline(key: string, due: number | null, earliestOnly = false) {
		return ctx.storage.transaction(async (storage) => {
			const prior = await storage.get<number>(key);
			if (due === null) await storage.delete(key);
			else if (!earliestOnly || prior === undefined || prior > due)
				await storage.put(key, due);
			const physical = await storage.getAlarm();
			if (due !== null && (physical === null || physical > due)) {
				// Remember an already armed alarm from before deadline tracking.
				if (
					key !== workspaceDeadline &&
					physical !== null &&
					(await storage.get(workspaceDeadline)) === undefined
				)
					await storage.put(workspaceDeadline, physical);
				await storage.setAlarm(due);
			}
		});
	}

	async function dispatch(scope: WorkspaceScope | undefined) {
		const now = Date.now();
		const due = await ctx.storage.transaction(async (storage) => {
			const normal = await storage.get<number>(workspaceDeadline);
			const deadlines = await storage.list<number>({ prefix: facetDeadline });
			const wakes: string[] = [];
			let next = normal !== undefined && normal > now ? normal : Infinity;
			if (normal !== undefined && normal <= now)
				await storage.delete(workspaceDeadline);
			for (const [key, time] of deadlines) {
				if (time <= now) {
					wakes.push(key.slice(facetDeadline.length));
					// Survive a reset before delivery or acknowledgement.
					await storage.put(key, now + WAKE_RETRY_MS);
				}
				next = Math.min(next, time <= now ? now + WAKE_RETRY_MS : time);
			}
			const physical = await storage.getAlarm();
			if (Number.isFinite(next) && (physical === null || physical > next))
				await storage.setAlarm(next);
			return wakes;
		});
		for (const id of due) {
			if (pending.has(id)) continue;
			// The chat was deleted since the read above.
			if (ctx.storage.kv.get(facetDeadline + id) === undefined) continue;
			pending.add(id);
			ctx.waitUntil(
				Promise.resolve(workspacePiFacet(ctx, id).drive())
					.catch((error: unknown) => {
						console.warn("Workspace Pi wake will retry", error);
					})
					.finally(() => pending.delete(id)),
			);
		}
	}

	return {
		dispatch,
		scheduleAlarm: (due: number) => setDeadline(workspaceDeadline, due, true),
		schedulePiWake: (conversationId: string, due: number | null) =>
			setDeadline(facetDeadline + conversationId, due),
	};
}
