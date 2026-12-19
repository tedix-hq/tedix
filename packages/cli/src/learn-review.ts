import { join } from "node:path";
import { readdirSync } from "node:fs";
import { targetKey } from "./learn-location";
import { readState, writeState } from "./learn-context-notes";
import {
	type OrganizationTarget,
	defaultOrganizationTarget,
} from "./agent-context-targets";
import type { Json } from "./learn-context-candidates";
import { type AskedProposal, respondSource } from "./learn-proposals";
import { cliRead } from "./hooks/cli-json-read";
import type { ContextDeps } from "./learn-context";
import {
	askedProposals,
	caller,
	contextOptions,
	stateDirectory,
} from "./learn-context-options";

function pick(spec: string | undefined, count: number): Set<number> {
	if (!spec) return new Set();
	if (spec === "all")
		return new Set(Array.from({ length: count }, (_, i) => i));
	const out = new Set<number>();
	for (const part of spec.split(",")) {
		const n = Number(part.trim());
		if (!Number.isInteger(n) || n < 1 || n > count)
			throw new Error(`No proposal ${part.trim()}; there are ${count}`);
		out.add(n - 1);
	}
	return out;
}

async function terminalAsk(question: string): Promise<string> {
	const { createInterface } = await import("node:readline/promises");
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return await rl.question(question);
	} finally {
		rl.close();
	}
}

function stateFiles(directory: string): string[] {
	try {
		return readdirSync(directory)
			.filter((f) => f.startsWith("context-") && f.endsWith(".json"))
			.sort()
			.map((f) => join(directory, f));
	} catch {
		return [];
	}
}

/**
 * `tedix learn review`: answer the proposals waiting in your Tedix inbox.
 * The same items are answerable in Tedix OS and in chat; accepting one makes
 * Tedix create its Work, declining it is remembered there.
 */
export async function runReview(
	args: string[],
	deps: ContextDeps = {},
): Promise<number> {
	const write = deps.write ?? ((line: string) => console.log(line));
	const options = contextOptions("learn review", args, [
		"--accept",
		"--reject",
		"--json",
	]);
	const read = deps.read ?? cliRead;
	const ask =
		deps.ask ??
		(process.stdin.isTTY && !options.json ? terminalAsk : undefined);
	const stateDir = deps.stateDir ?? stateDirectory();
	// Every organization onboarding ran for, plus the default one.
	const targets = new Map<string, OrganizationTarget>();
	const states = new Map<string, string>();
	for (const path of stateFiles(stateDir)) {
		const state = readState(path);
		if (!state?.target) continue;
		targets.set(targetKey(state.target), state.target);
		states.set(targetKey(state.target), path);
	}
	const fallback =
		"defaultTarget" in deps ? deps.defaultTarget : defaultOrganizationTarget();
	if (fallback && !targets.size) targets.set(targetKey(fallback), fallback);
	const results: Json = {};
	const interactive = !options.accept && !options.reject;
	const inboxes: Array<{
		key: string;
		call: ReturnType<typeof caller>;
		rows: AskedProposal[];
		truncated: boolean;
	}> = [];
	let failed = false;
	let any = false;
	for (const [key, target] of targets) {
		const call = caller(read, target);
		let rows: AskedProposal[];
		let truncated: boolean;
		try {
			({ rows, truncated } = await askedProposals(call, true));
		} catch (error) {
			failed = true;
			results[key] = {
				error: (error instanceof Error ? error.message : String(error)).slice(
					0,
					300,
				),
			};
			if (!options.json) write(`${key}: ${results[key].error}`);
			continue;
		}
		if (truncated) {
			any = true;
			results[key] = { truncated };
			if (!options.json)
				write(
					`${key}: Your inbox has more pages after the 30-page limit. Review the rest in Tedix (Work > Interactions).`,
				);
		}
		if (!rows.length) continue;
		any = true;
		inboxes.push({ key, call, rows, truncated });
	}
	const incomplete = failed || Object.values(results).some((r) => r.truncated);
	if (!interactive && incomplete)
		throw new Error(
			"Could not read every proposal. Review them in Tedix (Work > Interactions).",
		);

	const count = inboxes.reduce((total, { rows }) => total + rows.length, 0);
	const accept = pick(options.accept, count);
	const reject = pick(options.reject, count);
	for (const i of accept)
		if (reject.has(i))
			throw new Error(`Proposal ${i + 1} is both accepted and rejected`);

	let offset = 0;
	for (const { key, call, rows, truncated } of inboxes) {
		const start = offset;
		offset += rows.length;
		const listing = rows.map((r, i) => `    ${start + i + 1}. ${r.subject}`);
		if (interactive && !ask) {
			write(
				[
					`${key}: ${rows.length} proposal(s) in your Tedix inbox`,
					...listing,
					incomplete
						? "Answer proposals in Tedix (Work > Interactions) while the inbox listing is incomplete."
						: "Use the displayed numbers with --accept or --reject, or answer in Tedix (Work > Interactions).",
				].join("\n"),
			);
			continue;
		}
		if (interactive && ask) {
			write(
				`${key}: ${rows.length} proposal(s). y = create it, n = never ask again, s = skip for now, q = stop.`,
			);
			for (let i = 0; i < rows.length; i++) {
				const answer = (
					await ask(
						`${listing[i]}\n${rows[i]!.prompt.replace(/^/gm, "       ")}\n   Create it? [y/n/s/q] `,
					)
				)
					.trim()
					.toLowerCase();
				if (answer === "q") break;
				if (answer === "y") accept.add(start + i);
				else if (answer === "n") reject.add(start + i);
			}
		}
		const answers = [
			...[...accept]
				.filter((i) => i >= start && i < offset)
				.map((i) => ({ row: rows[i - start]!, accept: true })),
			...[...reject]
				.filter((i) => i >= start && i < offset)
				.map((i) => ({ row: rows[i - start]!, accept: false })),
		];
		const outcome = {
			accepted: 0,
			rejected: 0,
			created: 0,
			started: [] as Array<{ title: string; summary: string; link: string }>,
			errors: [] as string[],
		};
		let answered: Json = {};
		if (answers.length) {
			try {
				answered = await call(
					respondSource(
						answers.map(({ row, accept }) => ({
							id: row.id,
							version: row.version,
							accept,
						})),
					),
				);
			} catch (error) {
				outcome.errors.push(
					(error instanceof Error ? error.message : String(error)).slice(
						0,
						200,
					),
				);
			}
		}
		const statePathFor = states.get(key);
		const state = statePathFor ? readState(statePathFor) : null;
		const now = new Date().toISOString();
		for (const { row, accept } of answers) {
			const r = answered[row.id];
			if (!r || r.error) {
				if (r?.error) outcome.errors.push(String(r.error).slice(0, 200));
				continue;
			}
			if (accept) {
				outcome.accepted++;
				outcome.created += r.workItemIds.length;
				if (r.started?.summary)
					outcome.started.push({
						title: row.title,
						summary: String(r.started.summary),
						link: String(r.started.link ?? ""),
					});
			} else outcome.rejected++;
			if (state)
				state.decided[row.key] = {
					decision: accept ? "accepted" : "rejected",
					title: row.title,
					...(r.workItemIds[0] ? { workId: r.workItemIds[0] } : {}),
					at: now,
				};
		}
		if (state && statePathFor) {
			state.proposals = state.proposals.filter((p) => !state.decided[p.key]);
			writeState(statePathFor, state);
		}
		if (outcome.errors.length) failed = true;
		const stillPending = rows.length - outcome.accepted - outcome.rejected;
		results[key] = {
			...outcome,
			stillPending,
			...(truncated ? { truncated } : {}),
		};
		if (!options.json)
			write(
				[
					`${key}: accepted ${outcome.accepted} (${outcome.created} Work Items created), declined ${outcome.rejected}, ${stillPending} still pending ${truncated ? "in the pages checked" : "in your inbox"}${outcome.errors.length ? `; errors: ${outcome.errors.join("; ")}` : ""}`,
					...outcome.started.map(
						(s) => `  ${s.summary}${s.link ? ` ${s.link}` : ""}`,
					),
				].join("\n"),
			);
	}
	if (options.json) write(JSON.stringify(results));
	else if (!any && !failed)
		write(
			"No proposals to review. tedix learn onboard puts new ones in your Tedix inbox.",
		);
	return failed ? 2 : 0;
}
