import { READ_CEILING_MS } from "./lane-dispatch-calls";
import { requiredRepository } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import {
	HELD_ITEM_RECHECK_MS,
	revisionDispatchSkip,
} from "./lane-dispatch-skips";
import { recordDispatcherNextCheck } from "./dispatcher-health-record";
import type { ServeOptions } from "./lane-serve-options";
import type { RunnerDeps } from "./runner-deps";

function pruneHolds(holds: Map<string, number>, limit: number, now: number) {
	if (holds.size > limit)
		for (const [held, at] of holds) if (at <= now) holds.delete(held);
}

export function holdFailedItem(
	holds: Map<string, number>,
	key: string,
	until: number,
) {
	pruneHolds(holds, 256, Date.now());
	holds.set(key, until);
}

export function holdRecheck(
	holds: Map<string, number>,
	key: string,
	until?: number,
) {
	const now = Date.now();
	pruneHolds(holds, 2048, now);
	holds.set(
		key,
		Math.min(until ?? Number.POSITIVE_INFINITY, now + HELD_ITEM_RECHECK_MS),
	);
}

/** Project-only runners can keep the server filter. Repository runners
 * check the Work's target after listing, including across projects. */
export async function acceptedProject(
	project: ServeOptions["project"],
	registeredSources: () => Promise<Map<string, string>>,
) {
	return project && !(await registeredSources()).size ? project : undefined;
}

export async function pollRevisionSkip(
	host: {
		revisionSkips: Map<string, { version: number; reason: string }>;
		availableRepository: (item: DispatchItem) => Promise<string | undefined>;
		options: Pick<ServeOptions, "executor" | "project">;
		isCoordinated: boolean;
	},
	item: DispatchItem,
) {
	const cached = host.revisionSkips.get(item.id);
	const repository = await host.availableRepository(item);
	const canCache = !requiredRepository(item);
	if (canCache && cached?.version === item.version) return cached.reason;
	const reason = revisionDispatchSkip(
		item,
		host.options.executor,
		host.isCoordinated,
		repository,
		host.options.project,
	);
	if (reason && canCache)
		host.revisionSkips.set(item.id, { version: item.version, reason });
	else host.revisionSkips.delete(item.id);
	return reason;
}

/** A runner without a Git repository can take document and answer tasks in
 * an empty folder, but needs a project folder for code tasks. */
export function needsProjectFolder(
	host: {
		options: Pick<ServeOptions, "repo">;
		deps: Pick<RunnerDeps, "hasRepository">;
	},
	item: DispatchItem,
): string | undefined {
	return item.workKind === "coding" &&
		!requiredRepository(item) &&
		!host.deps.hasRepository(host.options.repo)
		? "This computer has no project folder; code tasks need one"
		: undefined;
}

/** A pass walks items one call at a time. Allow a full read at the start of
 * the pass and around each call, even when there are no runs to renew. */
export function notePassProgress(host: {
	ticking: boolean;
	stopping: boolean;
	directory: string;
}) {
	if (!host.ticking || host.stopping) return;
	recordDispatcherNextCheck(
		host.directory,
		new Date(Date.now() + READ_CEILING_MS).toISOString(),
	);
}
