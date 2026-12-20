import { readWorkspaceCredentials } from "./credential-store";
import { dispatchPlan } from "./lane-dispatch-assignment";
import { leaseMayBeLive } from "./lane-dispatch-attempts";
import type { DispatchItem } from "./lane-dispatch-projection";
import { laneHoldRequest } from "./lane-dispatch-requests";
import type { Receipt } from "./lane-receipts";
import { resolveCliSelectors } from "./organization-target";
import type { WorkRunner } from "./work-runner";

type HoldHost = Pick<
	WorkRunner,
	"call" | "holdRecheck" | "log" | "options" | "path" | "recheckAfter" | "save"
>;

/** The person signed in on this runner, asked when a task has no user owner. */
export function operatorUserId(
	runner: Pick<WorkRunner, "options">,
	item: DispatchItem,
) {
	if (item.accountableOwnerType === "user" && item.accountableOwnerId) return;
	const at = runner.options.scope.indexOf("--workspace");
	const { workspace } = resolveCliSelectors(
		{ workspace: at < 0 ? undefined : runner.options.scope[at + 1] },
		{ fallbackWorkspace: "" },
	);
	return workspace ? readWorkspaceCredentials(workspace)?.loginId : undefined;
}

/**
 * Make a parked revision visible: record the hold on the Work, which takes
 * it off the ready list until someone revises it, and ask its owner once.
 * Each step starts from the server's state, so a restart or a lost response
 * repeats nothing. Returns whether it spent a read.
 */
export async function recordHold(
	runner: HoldHost,
	receipt: Receipt,
	reason: string,
) {
	const key = `hold:${receipt.itemId}:${receipt.version}`;
	if (Date.now() < (runner.recheckAfter.get(key) ?? 0)) return false;
	try {
		const { workItem } = await runner.call<{ workItem: DispatchItem }>([
			"work",
			"get",
			receipt.itemId,
			"--input",
			'{"detail":"full"}',
		]);
		if (workItem?.id !== receipt.itemId)
			throw new Error("Hold could not read its Work");
		const plan = dispatchPlan(workItem).data;
		const held =
			plan?.state === "held" &&
			plan.reason === reason &&
			workItem.version === receipt.version + 1;
		// A finished or revised Work has nothing left to hold or ask about.
		if (
			workItem.disposition === "accepted" &&
			(held || workItem.version === receipt.version)
		) {
			if (workItem.activeAttempt && leaseMayBeLive(workItem.activeAttempt)) {
				runner.holdRecheck(key);
				return true;
			}
			const note = (receipt.completionError ?? receipt.note)?.slice(0, 1000);
			let version = workItem.version;
			if (!held) {
				const updated = await runner.call<{ version?: unknown }>([
					"work",
					"edit",
					receipt.itemId,
					"--input",
					JSON.stringify({
						expectedWorkItemVersion: version,
						laneDispatch: {
							state: "held",
							reason,
							...(note ? { note } : {}),
						},
					}),
				]);
				if (typeof updated?.version !== "number")
					throw new Error("Hold returned no Work version");
				version = updated.version;
			}
			const request = laneHoldRequest(
				{ ...workItem, version },
				{ reason, note },
				operatorUserId(runner, workItem),
			);
			if (request) {
				const created = await runner.call<{ id?: unknown }>([
					"work",
					"interaction-create",
					"--input",
					JSON.stringify(request),
				]);
				if (typeof created?.id !== "string")
					throw new Error("Hold request returned no id");
				runner.log("owner-request", receipt.itemId, `Request ${created.id}`);
			}
			runner.log("hold-recorded", receipt.itemId, reason);
		}
		receipt.holdRecorded = true;
		runner.save(
			runner.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
	} catch (error) {
		runner.holdRecheck(key);
		runner.log("hold-record-failed", receipt.itemId, String(error));
	}
	return true;
}

/**
 * A run that can only continue after a date: record that date as the Work's
 * start date, so no runner is handed the Work earlier and readiness says
 * why. Starts from the server's state, so a restart repeats nothing; a Work
 * that was revised or already waits at least that long is left alone.
 * Returns whether it spent a read.
 */
export async function recordNotBefore(
	runner: HoldHost,
	receipt: Receipt,
	notBefore: string,
) {
	const key = `not-before:${receipt.itemId}:${receipt.version}`;
	if (Date.now() < (runner.recheckAfter.get(key) ?? 0)) return false;
	try {
		const { workItem } = await runner.call<{ workItem: DispatchItem }>([
			"work",
			"get",
			receipt.itemId,
			"--input",
			'{"detail":"full"}',
		]);
		if (workItem?.id !== receipt.itemId)
			throw new Error("Start date could not read its Work");
		if (
			workItem.disposition === "accepted" &&
			workItem.version === receipt.version &&
			!(
				workItem.startAt &&
				Date.parse(workItem.startAt) >= Date.parse(notBefore)
			)
		) {
			if (workItem.activeAttempt && leaseMayBeLive(workItem.activeAttempt)) {
				runner.holdRecheck(key);
				return true;
			}
			const updated = await runner.call<{ version?: unknown }>([
				"work",
				"edit",
				receipt.itemId,
				"--input",
				JSON.stringify({
					expectedWorkItemVersion: workItem.version,
					startAt: notBefore,
				}),
			]);
			if (typeof updated?.version !== "number")
				throw new Error("Start date returned no Work version");
			runner.log("not-before-recorded", receipt.itemId, notBefore);
			const reason =
				receipt.laneResult?.outcome === "deferred"
					? receipt.laneResult.reason.slice(0, 1000)
					: "";
			await runner
				.call([
					"work",
					"comment",
					receipt.itemId,
					"--body",
					`The agent reported that this task cannot continue before ${notBefore}: ${reason}\nThe runner set that as the task's start date, so no runner starts it earlier. Clear or change the start date to start it sooner.`,
				])
				.catch((error) =>
					runner.log(
						"not-before-comment-failed",
						receipt.itemId,
						String(error),
					),
				);
		}
		receipt.notBeforeRecorded = true;
		runner.save(
			runner.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
	} catch (error) {
		runner.holdRecheck(key);
		runner.log("not-before-record-failed", receipt.itemId, String(error));
	}
	return true;
}
