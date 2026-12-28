import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { storedLoginEnv } from "./cli-profiles";
import { workLinkPage } from "./navigation";
import { configDir, findTedix, run } from "./shell";
import type { RunningTask } from "./status";

/** How a task that ran on this Mac ended, as a notification says it. */
export type TaskEnd = "finished" | "landed" | "needs-you" | "failed";

export interface TaskNotice extends Pick<
	RunningTask,
	"itemId" | "title" | "organization" | "workspace"
> {
	end: TaskEnd;
}

/** What the receipt of a run says now; undefined when it is gone. */
export interface TaskReceipt {
	phase?: unknown;
	outcome?: unknown;
}

const LIVE = new Set(["preparing", "admitted", "running", "settling"]);
/** A run whose receipt stays live this long after it stopped showing is dropped. */
const GIVE_UP_MS = 6 * 60 * 60_000;
/** How long a receipt that is gone is still looked for on the next checks. */
const MISSING_GRACE_MS = 30_000;
const REMEMBERED = 500;

/**
 * `wait`: the runner has not recorded the end yet. `skip`: nothing to say,
 * such as a cancelled run or a start that was put off for later.
 */
function taskEnd(receipt: TaskReceipt): TaskEnd | "wait" | "skip" {
	if (receipt.outcome === "waiting_on_user") return "needs-you";
	if (typeof receipt.phase === "string" && LIVE.has(receipt.phase))
		return "wait";
	if (receipt.phase !== "settled") return "skip";
	switch (receipt.outcome) {
		case "succeeded":
			return "finished";
		case "landed_unverified":
			return "landed";
		case "failed":
		case "rejected":
		case "expired":
			return "failed";
		default:
			return "skip";
	}
}

export function taskNoticeText(notice: TaskNotice): {
	title: string;
	body: string;
} {
	const title = {
		finished: "Task finished",
		landed: "Change saved, waiting for a check",
		"needs-you": "A task needs your answer",
		failed: "Task didn’t finish",
	}[notice.end];
	return {
		title,
		body: notice.title?.trim() || "Open it to see what happened.",
	};
}

async function readTaskOrganizations(workspace: string) {
	const tedix = findTedix();
	if (!tedix) return [];
	const result = await run(
		tedix,
		["--workspace", workspace, "orgs", "--json"],
		{
			cwd: homedir(),
			env: storedLoginEnv,
			timeoutMs: 20_000,
			stdoutOnly: true,
		},
	);
	if (!result.ok) return [];
	try {
		const rows: unknown = JSON.parse(result.output);
		return Array.isArray(rows) ? rows.filter(isRecord) : [];
	} catch {
		return [];
	}
}

const organizationReads = new Map<
	string,
	ReturnType<typeof readTaskOrganizations>
>();

function lookupTaskOrganizations(workspace: string) {
	const pending = organizationReads.get(workspace);
	if (pending) return pending;
	const read = readTaskOrganizations(workspace).finally(() =>
		organizationReads.delete(workspace),
	);
	organizationReads.set(workspace, read);
	return read;
}

/** A runner's tenant ID can differ from the slug in its Tedix OS address. */
export async function taskNoticeDestination(
	notice: TaskNotice,
	protocol: string,
	readOrganizations = lookupTaskOrganizations,
): Promise<{ link: string; page: string } | undefined> {
	const { itemId, organization, workspace } = notice;
	if (!organization || !workspace) return;
	const rows = await readOrganizations(workspace);
	const match =
		rows.find(
			(row) => row.org === organization || row.descopeTenantId === organization,
		) ?? rows.find((row) => row.slug === organization);
	const slug = match?.slug;
	if (typeof slug !== "string" || !slug) return;
	const link = new URL(`${protocol}://work`);
	link.searchParams.set("item", itemId);
	link.searchParams.set("org", slug);
	const page = workLinkPage(link.href, protocol);
	if (page) return { link: link.href, page };
}

/** One run's receipt: the same item can run again under another receipt. */
function runKey(task: RunningTask): string {
	return `${task.runnerKey ?? ""}/${task.receipt ?? task.itemId}`;
}

/**
 * Turns successive lists of tasks running on this Mac into notices. Only a
 * run this app saw running can produce one, so runs that ended before the
 * app started stay quiet. A run that stops showing waits for its receipt to
 * record the end, which also covers a status read that missed it; each run
 * produces at most one notice. A receipt that was missing on a check can only
 * still ask for an answer, and a newer run of the item drops the older one.
 */
export class TaskNotifier {
	private running = new Map<string, RunningTask>();
	private ending = new Map<
		string,
		{ task: RunningTask; since: number; missedAt?: number }
	>();
	private told = new Set<string>();

	constructor(
		private readonly read: (
			task: RunningTask,
		) => TaskReceipt | undefined = readTaskReceipt,
	) {}

	observe(active: RunningTask[], now = Date.now()): TaskNotice[] {
		const current = new Map(active.map((task) => [runKey(task), task]));
		for (const [key, task] of this.running)
			if (!current.has(key)) this.ending.set(key, { task, since: now });
		for (const [key, task] of current) {
			this.ending.delete(key);
			if (this.running.has(key)) continue;
			for (const [older, { task: previous }] of this.ending)
				if (
					previous.itemId === task.itemId &&
					previous.organization === task.organization
				)
					this.ending.delete(older);
		}
		this.running = current;

		const notices: TaskNotice[] = [];
		for (const [key, ending] of this.ending) {
			const { task, since, missedAt } = ending;
			if (missedAt !== undefined && now - missedAt >= MISSING_GRACE_MS) {
				this.ending.delete(key);
				continue;
			}
			const receipt = this.read(task);
			if (!receipt && task.runnerKey && task.receipt) {
				ending.missedAt ??= now;
				continue;
			}
			const end = receipt ? taskEnd(receipt) : "skip";
			if (end === "wait" && now - since < GIVE_UP_MS) continue;
			this.ending.delete(key);
			if (end === "wait" || end === "skip" || this.told.has(key)) continue;
			if (missedAt !== undefined && end !== "needs-you") continue;
			this.remember(key);
			const { itemId, title, organization, workspace } = task;
			notices.push({ itemId, title, organization, workspace, end });
		}
		return notices;
	}

	private remember(key: string): void {
		this.told.add(key);
		if (this.told.size > REMEMBERED)
			this.told.delete(this.told.values().next().value as string);
	}
}

/** Reads the receipt a runner keeps for a task under ~/.tedix/dispatchers. */
function readTaskReceipt(task: RunningTask): TaskReceipt | undefined {
	if (!task.runnerKey || !task.receipt) return undefined;
	try {
		return JSON.parse(
			readFileSync(
				join(configDir(), "dispatchers", task.runnerKey, task.receipt),
				"utf8",
			),
		) as TaskReceipt;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		// Caught mid-write: the next poll reads it again.
		return { phase: "running" };
	}
}
