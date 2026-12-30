import { ORPCError } from "@orpc/server";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import { listTediTasksToStart } from "@tedix/db/queries/work-items/repeating-tasks";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { type BaseContext, createContext } from "../rpc/context";
import { personContext } from "../rpc/person-context";
import { workItemOperatorAuthor } from "../rpc/routers/work-items/operator-policy";
import { startAssignedTedi } from "../rpc/routers/work-items/proposal-start-helpers";
import { readCallerReadiness } from "../rpc/routers/work-items/work-item-readiness";

const READ = 200;
/** The next tick, some minutes later, takes the rest. */
const STARTS_PER_TICK = 25;
const JOB_URL = "https://jobs.internal/repeating-tedi-tasks";

/**
 * Starts tedis on the repeating tasks whose day has come. Each run is started
 * for the person who set the repeat, so what they may do is checked again.
 */
export async function startRepeatingTediTasks(
	env: CloudflareEnv,
	db: BaseContext["db"],
	now: Date,
) {
	const counts = { started: 0, waiting: 0, notStarted: 0 };
	const tasks = await listTediTasksToStart(db, { now, limit: READ });
	for (const task of tasks) {
		if (counts.started + counts.notStarted >= STARTS_PER_TICK) break;
		try {
			counts[await startTask(env, db, task)] += 1;
		} catch (error) {
			// Nothing was recorded, so the next tick tries again.
			counts.notStarted += 1;
			console.warn("[repeating-tasks] could not start a tedi", {
				workItemId: task.id,
				error: error instanceof Error ? error.name : "unknown",
			});
		}
	}
	return counts;
}

async function startTask(
	env: CloudflareEnv,
	db: BaseContext["db"],
	task: WorkItem,
): Promise<"started" | "waiting" | "notStarted"> {
	const setBy =
		typeof task.metadata?.repeatsSetBy === "string"
			? task.metadata.repeatsSetBy
			: "";
	// Without waitUntil the start is awaited here, inside the job.
	const person = personContext(
		env,
		db,
		task.orgId,
		await getMemberByCanonicalUserId(db, task.orgId, setBy),
		JOB_URL,
	);
	if (person) person.startedOnSchedule = true;
	const allowed =
		person !== null &&
		(await workItemOperatorAuthor(person, task, "acceptance").then(
			() => true,
			(error: unknown) => {
				if (error instanceof ORPCError && error.code === "FORBIDDEN")
					return false;
				throw error;
			},
		));
	if (!allowed) {
		await startAssignedTedi(
			createContext(new Request(JOB_URL), env, undefined, db),
			task,
			{ id: setBy },
			"the person who set it to repeat can no longer start it. An owner or admin can set the repeat again",
		);
		return "notStarted";
	}
	// An approval, a budget or credits can still be missing.
	const readiness = await readCallerReadiness(person, {
		orgId: task.orgId,
		id: task.id,
	});
	if (!readiness.ready) return "waiting";
	const receipt = await startAssignedTedi(person, task, { id: setBy });
	return receipt?.status === "started" ? "started" : "notStarted";
}
