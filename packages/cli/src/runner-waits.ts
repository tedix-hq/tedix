import {
	WorkItemWaitCursorSchema as WorkWaitCursorSchema,
	WorkWaitResultSchema,
} from "@tedix/api-contract/schemas/work-wait";
import * as z from "zod";
import { laneWaitResponse, laneWaitTerminal, type LaneWait } from "./lane-wait";
import { createHash } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Receipt } from "./lane-receipts";
import { hasSettledOutcome } from "./lane-retry-state";
import type { DispatchItem } from "./lane-dispatch-projection";
import { OWNER_HOLD, laneDelegationRequest } from "./lane-dispatch-requests";
import { operatorUserId } from "./runner-holds";
import type { WorkRunner } from "./work-runner";

export { operatorUserId, recordHold, recordNotBefore } from "./runner-holds";

type WaitHost = Pick<
	WorkRunner,
	| "call"
	| "cooldownUntil"
	| "delegationRequests"
	| "deps"
	| "directory"
	| "log"
	| "options"
	| "ownerEnv"
	| "path"
	| "save"
	| "workWaits"
>;

/** A held Work never occupies the dispatcher's serialized call queue. */
async function waitForWork(runner: WaitHost, row: Receipt) {
	const key = runner.path({ id: row.itemId, version: row.version });
	const input = {
		interactionId:
			row.laneResult?.outcome === "waiting_on_user"
				? row.laneResult.interactionId
				: undefined,
		...(row.waitCursor
			? { cursor: WorkWaitCursorSchema.parse(row.waitCursor) }
			: {}),
		timeoutMs: row.waitCursor ? 25_000 : 0,
	};
	const read = async () => {
		const result = WorkWaitResultSchema.parse(
			await runner.deps.cli(
				[
					...runner.options.scope,
					"work",
					"wait",
					row.itemId,
					"--input",
					JSON.stringify(input),
				],
				{ ...runner.ownerEnv, TEDIX_CLI_COMPONENT: "dispatcher" },
				undefined,
				() => runner.cooldownUntil(),
				35_000,
			),
		);
		if (
			!("workItemId" in result.cursor) ||
			result.cursor.workItemId !== row.itemId ||
			// `null` means the request is not on this Work Item; the caller
			// releases the hold because its answer can never release it.
			(input.interactionId !== undefined &&
				result.cursor.interaction !== null &&
				result.cursor.interaction?.id !== input.interactionId)
		)
			throw new Error("Work wait returned a cursor for another request");
		return result;
	};
	// Snapshot before the first detail read, including after an upgrade.
	if (!row.waitCursor) return read();
	const pending = runner.workWaits.get(key);
	if (!pending) {
		const state: {
			result?: z.infer<typeof WorkWaitResultSchema>;
			error?: unknown;
		} = {};
		runner.workWaits.set(key, state);
		void read().then(
			(result) => {
				state.result = result;
			},
			(error) => {
				state.error = error;
			},
		);
		return;
	}
	if (pending.error) {
		runner.workWaits.delete(key);
		throw pending.error;
	}
	if (!pending.result) return;
	runner.workWaits.delete(key);
	return pending.result;
}

export async function releaseWaits(
	runner: WaitHost,
	rows: Receipt[],
	workVersion: number,
): Promise<boolean> {
	for (const row of rows) {
		if (row.version === workVersion) {
			// The run ended while waiting: it settled as a wait, or its lease
			// elapsed with the wait retained. Either way only the question
			// decides whether dispatch may resume.
			const ended =
				(hasSettledOutcome(row) &&
					["cancelled", "waiting_on_user"].includes(row.outcome ?? "")) ||
				(row.phase === "deferred" && row.outcome === "expired");
			if (
				!ended ||
				row.admissionState !== "admitted" ||
				!row.attemptId ||
				!row.session ||
				!row.executorKey
			)
				return false;
			if (Date.now() < (row.waitRetryAt ?? 0)) return false;
			try {
				const page = await waitForWork(runner, row);
				if (!page) return false;
				const wait = row.laneResult as LaneWait;
				if ("interaction" in page.cursor && page.cursor.interaction === null) {
					// The run waited on a request raised on another Work Item,
					// such as the parent it serves. Only an answer to a request
					// on this item can resume it, so the hold would never end;
					// dispatch the item again instead.
					runner.log(
						"interaction-wait-released",
						row.itemId,
						`request ${wait.interactionId} is not on this Work Item`,
					);
					row.waitCursor = undefined;
					row.waitRetryAt = undefined;
				} else {
					const initial = !row.waitCursor;
					if (!initial && page.reason === "timeout") {
						row.waitCursor = WorkWaitCursorSchema.parse(page.cursor);
						runner.save(
							runner.path({ id: row.itemId, version: row.version }),
							row,
						);
						return false;
					}
					const detail = await runner.call([
						"work",
						"interaction-get",
						wait.interactionId,
						"--input",
						"{}",
					]);
					const responseId = laneWaitResponse(wait, detail);
					row.waitCursor = WorkWaitCursorSchema.parse(page.cursor);
					row.waitRetryAt = undefined;
					runner.save(
						runner.path({ id: row.itemId, version: row.version }),
						row,
					);
					if (!responseId && !laneWaitTerminal(wait, detail)) return false;
					if (responseId) row.waitResponseId = responseId;
				}
			} catch (error) {
				// A saved position the server refuses would fail every pass;
				// the next pass takes a fresh snapshot and reads the request.
				row.waitCursor = undefined;
				row.waitRetryAt = Date.now() + 60_000;
				runner.save(runner.path({ id: row.itemId, version: row.version }), row);
				runner.log("interaction-read-held", row.itemId, String(error));
				return false;
			}
		}
		// A verified answer, a request that can no longer produce one, or a
		// newer Work revision each end this receipt's hold on dispatch.
		runner.workWaits.delete(
			runner.path({ id: row.itemId, version: row.version }),
		);
		row.waitReleasedAt = Date.now();
		row.phase = "deferred";
		row.recheckAt = 0;
		runner.save(runner.path({ id: row.itemId, version: row.version }), row);
	}
	return true;
}

/** Raise or reuse the one owner request a delegation skip needs. */
export async function requestDelegation(
	runner: WaitHost,
	item: DispatchItem,
	reason: string,
) {
	if (!reason.startsWith(OWNER_HOLD)) return;
	const request = laneDelegationRequest(
		item,
		reason,
		operatorUserId(runner, item),
	);
	if (!request) return;
	const key = `${item.id}:${item.version}:${request.requestedFrom.id}`;
	if (runner.delegationRequests.has(key)) return;
	const receipt = join(
		runner.directory,
		`delegation-${createHash("sha256").update(key).digest("hex")}.state`,
	);
	if (existsSync(receipt)) return;
	try {
		const created = await runner.call<{ id: string }>([
			"work",
			"interaction-create",
			"--input",
			JSON.stringify(request),
		]);
		if (typeof created.id !== "string")
			throw new Error("Delegation request returned no id");
		runner.delegationRequests.set(key, created.id);
		writeFileSync(`${receipt}.tmp`, JSON.stringify({ key, id: created.id }), {
			mode: 0o600,
		});
		renameSync(`${receipt}.tmp`, receipt);
		runner.log("owner-request", item.id, `Request ${created.id}`);
	} catch (error) {
		runner.log("owner-request-failed", item.id, String(error));
	}
}
