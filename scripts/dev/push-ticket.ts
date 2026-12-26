import {
	closeSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** What became of a commit the runner tried to publish for a tedi. */
export type PublishReport = {
	/**
	 * "failed" and "conflict" are the change's own fault and go back to the
	 * tedi. "review" needs another agent. "stopped" says nothing about the change.
	 * "deferred" asks the runner to publish the same commit on a later pass: the
	 * Mac was too slow or the sandbox for the checks broke.
	 */
	result: "landed" | "failed" | "conflict" | "review" | "stopped" | "deferred";
	reason?: string;
	/** The checks that ran in the sandbox. */
	checks?: string[];
	/** The runner moved the commits onto a newer origin/main. */
	rebased?: boolean;
	/** The checked SHA sent to the remote, when its answer was lost. */
	attemptedSha?: string;
};

export type PushTicket = {
	id: string;
	head: string;
	work: string;
	session: string;
	dryRun: boolean;
	exitCode?: number;
	landedSha?: string;
	refusal?: string;
	/** The runner publishes this commit for a tedi; see assigned-publish.ts. */
	assigned?: boolean;
	publish?: PublishReport;
};

export const validPushTicket = (id: string) => /^\d+-[1-9]\d*$/.test(id);
export const pushTicketLog = (common: string, id: string) =>
	join(common, "push-results", `${id}.log`);

const receiptPath = (common: string, id: string) =>
	join(common, "push-results", `${id}.receipt.json`);

export function writePushTicket(common: string, ticket: PushTicket) {
	atomicWrite(receiptPath(common, ticket.id), JSON.stringify(ticket));
}

export function atomicWrite(file: string, value: string) {
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, value, { mode: 0o600 });
	renameSync(temporary, file);
}

export function readPushTicket(common: string, id: string): PushTicket | null {
	if (!validPushTicket(id)) return null;
	try {
		const ticket = JSON.parse(
			readFileSync(receiptPath(common, id), "utf8"),
		) as PushTicket;
		return ticket?.id === id &&
			/^[0-9a-f]{40}$/.test(ticket.head) &&
			typeof ticket.work === "string" &&
			typeof ticket.session === "string" &&
			typeof ticket.dryRun === "boolean" &&
			(ticket.exitCode === undefined || Number.isInteger(ticket.exitCode)) &&
			(ticket.refusal === undefined || typeof ticket.refusal === "string")
			? ticket
			: null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function pushTicketState(ticket: PushTicket) {
	if (ticket.exitCode === 0) return "passed";
	// The queue worker exits with 130 when it receives a shutdown signal.
	if (ticket.exitCode === 130) return "interrupted";
	if (ticket.exitCode !== undefined) return "failed";
	return isAlive(Number(ticket.id.split("-")[1])) ? "pending" : "interrupted";
}

export function pushTicketRefusal(common: string, ticket: PushTicket): string {
	if (ticket.refusal) return ticket.refusal.slice(0, 400);
	const log = pushTicketLog(common, ticket.id);
	try {
		const fd = openSync(log, "r");
		try {
			const size = fstatSync(fd).size;
			const tail = Buffer.alloc(Math.min(size, 8192));
			const count = readSync(fd, tail, 0, tail.length, size - tail.length);
			const refusal = tail
				.toString("utf8", 0, count)
				.split("\n")
				.reverse()
				.find((line) => line.startsWith("Push refused:"));
			if (refusal) return refusal.slice(0, 400);
		} finally {
			closeSync(fd);
		}
	} catch {
		// A worker may have stopped before it could write a refusal.
	}
	return pushTicketState(ticket) === "interrupted"
		? `Push ticket ${ticket.id} stopped before recording a result; see ${log}.`
		: `Push ticket ${ticket.id} failed; see ${log}.`;
}
