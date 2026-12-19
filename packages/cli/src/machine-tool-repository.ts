import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	failure,
	type machineToolCommands,
	overflowed,
} from "./machine-tool-commands";
import { parseJson } from "./parse-json";

const FAILURE_LINE = /##\[error\]|FAIL|error TS|AssertionError/;
const CI_RUN_FIELDS =
	"databaseId,workflowName,displayTitle,status,conclusion,headSha,headBranch,event,createdAt,url";

export function machineRepositoryTools({
	git,
	gh,
	mainCommit,
	resolveCommit,
	repositoryName,
}: ReturnType<typeof machineToolCommands>) {
	return {
		async list_commits(input: MachineToolInput) {
			const main = await mainCommit();
			const head =
				input.headSha === undefined
					? main
					: await resolveCommit(String(input.headSha), "head");
			const range =
				input.baseSha === undefined
					? head
					: `${await resolveCommit(String(input.baseSha), "base")}..${head}`;
			if (input.baseSha !== undefined) {
				const shallow = await git(["rev-parse", "--is-shallow-repository"]);
				if (shallow.status !== 0) throw failure("Checking history", shallow);
				if (shallow.stdout.trim() === "true") {
					const roots = await git([
						"rev-list",
						"--max-parents=0",
						"--max-count=1",
						range,
					]);
					if (roots.status !== 0) throw failure("Checking the range", roots);
					if (roots.stdout.trim())
						throw new Error(
							"This machine's shallow history cannot verify the full commit range",
						);
				}
			}
			const log = await git([
				"log",
				"--no-color",
				...(input.baseSha === undefined ? [] : ["--full-history"]),
				"-n",
				String(input.limit ?? 20),
				"--format=%h %cI %s",
				range,
				"--",
				...(input.path === undefined ? [] : [String(input.path)]),
			]);
			if (log.status !== 0) throw failure("Listing commits", log);
			return log.stdout.trim() || "No commits";
		},

		async read_commit(input: MachineToolInput) {
			await mainCommit();
			const shown = await git(
				[
					"show",
					"--no-color",
					"--no-ext-diff",
					"--no-textconv",
					"--stat",
					"--patch",
					"--format=commit %H%nDate: %cI%n%n%B",
					`${String(input.sha).toLowerCase()}^{commit}`,
					"--",
				],
				{ maxBuffer: 4 * 1024 * 1024 },
			);
			if (shown.status !== 0 && !overflowed(shown))
				throw failure("Reading the commit", shown);
			return shown.stdout;
		},

		async read_ci_runs(input: MachineToolInput) {
			const repo = await repositoryName();
			let selector = ["--branch", "main"];
			if (input.sha !== undefined) {
				await mainCommit();
				// CI is asked by full commit id.
				const full = await git([
					"rev-parse",
					"--verify",
					"--quiet",
					`${String(input.sha).toLowerCase()}^{commit}`,
				]);
				selector = [
					"--commit",
					full.status === 0 ? full.stdout.trim() : String(input.sha),
				];
			}
			const listed = await gh([
				"run",
				"list",
				"--repo",
				repo,
				"--limit",
				String(input.limit ?? 5),
				"--json",
				CI_RUN_FIELDS,
				...selector,
			]);
			if (listed.status !== 0) throw failure("Reading CI runs", listed);
			const runs: unknown = parseJson(listed.stdout);
			if (!Array.isArray(runs) || !runs.length) return "No CI runs";
			// The job log tool needs a job id, so a failed run names its failed jobs.
			const rows = await Promise.all(
				runs.filter(isRecord).map(async (row) => {
					if (row.conclusion !== "failure") return row;
					const viewed = parseJson(
						(
							await gh([
								"run",
								"view",
								String(row.databaseId),
								"--repo",
								repo,
								"--json",
								"jobs",
							])
						).stdout,
					);
					const jobs = isRecord(viewed) ? viewed.jobs : undefined;
					return {
						...row,
						failedJobs: (Array.isArray(jobs) ? jobs : []).flatMap((job) =>
							isRecord(job) && job.conclusion === "failure"
								? [{ jobId: String(job.databaseId), name: job.name }]
								: [],
						),
					};
				}),
			);
			return rows.map((row) => JSON.stringify(row)).join("\n");
		},

		async read_ci_job_log(input: MachineToolInput) {
			const args = [
				"api",
				`repos/${await repositoryName()}/actions/jobs/${input.jobId}/logs`,
			];
			// Newer versions hold back a log with colour codes unless told
			// otherwise; older ones do not know the option.
			let log = await gh([...args, "--allow-escape-sequences"], {
				timeout: 45_000,
			});
			if (log.status !== 0 && /unknown flag/i.test(log.stderr))
				log = await gh(args, { timeout: 45_000 });
			if (log.status !== 0 && !overflowed(log))
				throw failure("Reading the job log", log);
			const lines = log.stdout
				.split("\n")
				.map((line) =>
					line
						// oxlint-disable-next-line no-control-regex -- strips colour codes
						.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
						.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z /, "")
						.trimEnd(),
				)
				.filter(Boolean);
			if (typeof input.contains === "string") {
				const needle = input.contains;
				const matches = lines.filter((line) => line.includes(needle));
				const shown = matches.slice(-30);
				const extent = overflowed(log) ? "partial log" : "log";
				return [
					`${matches.length} matching lines in the ${extent}; showing the last ${shown.length}`,
					...shown.map((line) => {
						const start = Math.max(0, line.indexOf(needle) - 120);
						return line.slice(start, start + 500);
					}),
				].join("\n");
			}
			const failures = lines.filter((line) => FAILURE_LINE.test(line));
			const shown = failures.length ? failures : lines.slice(-30);
			return `${
				failures.length
					? `${failures.length} failure lines of ${lines.length} log lines`
					: `No failure lines in ${lines.length} log lines; the last ${shown.length}:`
			}\n${shown.map((line) => line.slice(0, 500)).join("\n")}`;
		},
	};
}
