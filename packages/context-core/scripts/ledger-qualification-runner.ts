import { createHash, randomUUID } from "node:crypto";
import {
	mkdir,
	open,
	readFile,
	readdir,
	rename,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
	getLedgerEvaluationCase,
	hashLedgerEvaluationCase,
	listLedgerEvaluationCases,
} from "../src/ledger-model-evaluation";
import {
	LEDGER_QUALIFICATION_GRADING_VERSION,
	type LedgerEvaluationSurface,
	type LedgerEvaluationPromptVariant,
} from "../src/ledger-model-evaluation-types";
import {
	cliFailureEvidence,
	ManagedEvaluationDenied,
	ManagedEvaluationInterrupted,
} from "./ledger-qualification-cli-envelope";
import {
	MODELS,
	validateIdentity,
	type EvaluationCaller,
	type Job,
	type ModelRef,
} from "./ledger-qualification-contract";
import {
	validateContinuation,
	validateStoredReceipt,
	type RecordResult,
	type ReviewedLedgerContinuation,
} from "./ledger-qualification-receipts";

export async function runLedgerQualification(
	directory: string,
	call: EvaluationCaller,
	models: ModelRef[] = MODELS,
	maxCalls = 12,
	options: {
		continuation?: ReviewedLedgerContinuation;
		organization?: string;
		callable?: string;
		toolName?: string;
		surface?: LedgerEvaluationSurface;
		promptVariant?: LedgerEvaluationPromptVariant;
	} = {},
) {
	if (
		(options.surface !== undefined &&
			!["status", "intake", "reply", "lesson"].includes(options.surface)) ||
		(options.promptVariant !== undefined &&
			!["production", "shorter_status"].includes(options.promptVariant)) ||
		(options.promptVariant === "shorter_status" &&
			options.surface !== undefined &&
			options.surface !== "status")
	)
		throw new Error(
			"Invalid fixed evaluation surface/prompt-variant selection",
		);
	let dispatched = 0;
	let stopped = false;
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const groups = models
		.flatMap((modelRef) =>
			["production", "shorter_status"].flatMap((variant) =>
				["status", "intake", "reply", "lesson"]
					.filter((surface) => variant === "production" || surface === "status")
					.map((surface) => ({
						modelRef,
						surface: surface as LedgerEvaluationSurface,
						promptVariant: variant as LedgerEvaluationPromptVariant,
					})),
			),
		)
		.filter(
			(group) =>
				(options.surface === undefined || group.surface === options.surface) &&
				(options.promptVariant === undefined ||
					group.promptVariant === options.promptVariant),
		);
	const reviewedFailures = options.continuation
		? await validateContinuation(
				directory,
				options.continuation,
				options.organization,
				options.callable,
				options.toolName,
			)
		: undefined;
	// Inspect the whole journal before either concurrent worker may dispatch.
	// A failed or unsettled receipt outside the first scheduled job still blocks.
	if (!reviewedFailures) {
		for (const file of await readdir(directory)) {
			if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
			const stored = JSON.parse(
				await readFile(join(directory, file), "utf8"),
			) as RecordResult;
			if (stored.denied)
				throw new ManagedEvaluationDenied(
					"Stored qualification was denied; resolve authorization before a new evaluation",
					stored.cliFailure,
				);
			if (stored.interrupted)
				throw new ManagedEvaluationInterrupted(
					"Stored qualification has an indeterminate CLI failure; review evidence before continuing unrelated jobs",
					stored.cliFailure ?? cliFailureEvidence(null),
				);
			if (stored.state !== "completed")
				throw new Error(
					`Unsettled evaluation ${stored.evaluationId}; inspect provider receipt before any new call`,
				);
			await validateStoredReceipt(stored, file);
		}
	}
	const excluded = (job: Pick<Job, "modelRef" | "surface" | "promptVariant">) =>
		!!reviewedFailures?.some(
			(failed) =>
				job.modelRef === failed.job.modelRef &&
				job.surface === failed.job.surface &&
				job.promptVariant === failed.job.promptVariant,
		);
	const records: RecordResult[] = [];
	if (reviewedFailures) {
		// Exclusion stops dispatch and re-grading, not historical cost accounting.
		// validateContinuation already checked every other receipt in this journal.
		for (const file of await readdir(directory)) {
			if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
			const stored = JSON.parse(
				await readFile(join(directory, file), "utf8"),
			) as RecordResult;
			if (excluded(stored.job)) records.push(stored);
		}
	}

	async function execute(job: Job): Promise<RecordResult | null> {
		const fixture = getLedgerEvaluationCase(
			job.surface,
			job.caseId,
			job.promptVariant,
		)!;
		const hashes = await hashLedgerEvaluationCase(fixture);
		const key = createHash("sha256")
			.update(JSON.stringify({ job, ...hashes }))
			.digest("hex");
		const path = join(directory, `${key}.json`);
		let existing: RecordResult | undefined;
		try {
			existing = JSON.parse(await readFile(path, "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (existing) {
			if (
				JSON.stringify(existing.job) !== JSON.stringify(job) ||
				existing.systemHash !== hashes.systemHash ||
				existing.inputHash !== hashes.inputHash
			)
				throw new Error("Persisted evaluation identity mismatch");
			// An interrupted request may have been billed. Never repeat it automatically.
			if (existing.denied)
				throw new ManagedEvaluationDenied(
					"Stored qualification was denied; resolve authorization before a new evaluation",
				);
			if (existing.interrupted)
				throw new ManagedEvaluationInterrupted(
					"Stored qualification has an indeterminate CLI failure; review evidence before continuing unrelated jobs",
					existing.cliFailure ?? cliFailureEvidence(null),
				);
			if (existing.state !== "completed")
				throw new Error(
					`Unsettled evaluation ${existing.evaluationId}; inspect provider receipt before any new call`,
				);
			if (existing.response) {
				validateIdentity(existing.response, job, existing.evaluationId);
				if (
					existing.response.systemHash !== hashes.systemHash ||
					existing.response.inputHash !== hashes.inputHash
				)
					throw new Error("Persisted evaluation response hash mismatch");
			}
			let freshGrade = existing.response
				? fixture.grade(
						existing.response.status === "completed"
							? existing.response.output
							: null,
					)
				: existing.grade;
			// Re-grading cannot turn an execution or custody failure into a pass.
			if (existing.error)
				freshGrade = {
					passed: false,
					failures: [
						...new Set([...(freshGrade?.failures ?? []), existing.error]),
					],
					parsed: freshGrade?.parsed ?? null,
				};
			if (
				existing.gradingVersion !== LEDGER_QUALIFICATION_GRADING_VERSION ||
				JSON.stringify(existing.grade) !== JSON.stringify(freshGrade)
			) {
				existing.gradeHistory = [
					...(existing.gradeHistory ?? []),
					{
						gradingVersion: existing.gradingVersion ?? null,
						grade: existing.grade ?? null,
						replacedAt: new Date().toISOString(),
					},
				];
				existing.grade = freshGrade;
				existing.gradingVersion = LEDGER_QUALIFICATION_GRADING_VERSION;
				const temporary = `${path}.tmp`;
				await writeFile(temporary, JSON.stringify(existing, null, 2), {
					mode: 0o600,
				});
				await rename(temporary, path);
			}
			return existing;
		}
		if (stopped || dispatched >= maxCalls) return null;
		dispatched++;
		const record: RecordResult = {
			job,
			evaluationId: randomUUID(),
			state: "started",
			gradingVersion: LEDGER_QUALIFICATION_GRADING_VERSION,
			...hashes,
		};
		const file = await open(path, "wx", 0o600);
		try {
			await file.writeFile(JSON.stringify(record));
			await file.sync();
		} finally {
			await file.close();
		}
		try {
			const { repetition: _, ...input } = job;
			const response = await call({
				...input,
				evaluationId: record.evaluationId,
			});
			record.response = response;
			validateIdentity(response, job, record.evaluationId);
			if (
				response.systemHash !== hashes.systemHash ||
				response.inputHash !== hashes.inputHash
			)
				throw new Error("Managed evaluation prompt hash mismatch");
			record.grade = fixture.grade(
				response.status === "completed" ? response.output : null,
			);
		} catch (error) {
			if (error instanceof ManagedEvaluationDenied) {
				stopped = true;
				record.denied = true;
				record.cliFailure = error.evidence;
			} else if (error instanceof ManagedEvaluationInterrupted) {
				stopped = true;
				record.interrupted = true;
				record.cliFailure = error.evidence;
			}
			record.error = error instanceof Error ? error.message : String(error);
			record.grade = { passed: false, failures: [record.error], parsed: null };
		}
		record.state = "completed";
		const temporary = `${path}.tmp`;
		await writeFile(temporary, JSON.stringify(record, null, 2), {
			mode: 0o600,
		});
		await rename(temporary, path);
		if (record.denied) throw new ManagedEvaluationDenied(record.error!);
		if (record.interrupted)
			throw new ManagedEvaluationInterrupted(record.error!, record.cliFailure!);
		return record;
	}
	// At most two paid requests in flight. Every group is screened once first.
	async function batch(jobs: Job[]) {
		const output: RecordResult[] = [];
		let next = 0;
		const settled = await Promise.allSettled(
			[0, 1].map(async () => {
				while (!stopped && next < jobs.length) {
					const job = jobs[next++]!;
					let result: RecordResult | null;
					try {
						result = await execute(job);
					} catch (error) {
						stopped = true;
						throw error;
					}
					if (result) {
						output.push(result);
						records.push(result);
					}
				}
			}),
		);
		const failure = settled.find((row) => row.status === "rejected");
		if (failure?.status === "rejected") throw failure.reason;
		return output;
	}
	// Interleave models/variants for each case to reduce timing and provider-load bias.
	const screenJobs = listLedgerEvaluationCases().flatMap((row) =>
		groups
			.filter((group) => group.surface === row.surface)
			.map((group) => ({ ...group, caseId: row.caseId, repetition: 0 })),
	);
	const screen = await batch(screenJobs.filter((job) => !excluded(job)));
	const passing = groups.filter((group) => {
		if (excluded(group)) return false;
		const expected = screenJobs.filter(
			(job) =>
				job.surface === group.surface &&
				job.modelRef === group.modelRef &&
				job.promptVariant === group.promptVariant,
		);
		const selected = screen.filter(
			(row) =>
				row.job.surface === group.surface &&
				row.job.modelRef === group.modelRef &&
				row.job.promptVariant === group.promptVariant,
		);
		return (
			selected.length === expected.length &&
			selected.every((row) => row.grade?.passed)
		);
	});
	await batch(
		[1, 2].flatMap((repetition) =>
			listLedgerEvaluationCases().flatMap((row) =>
				passing
					.filter((group) => group.surface === row.surface)
					.map((group) => ({ ...group, caseId: row.caseId, repetition })),
			),
		),
	);
	return {
		dispatched,
		continuation: options.continuation ?? null,
		records,
		groups: groups.map((group) => {
			const selected = records.filter(
				(row) =>
					row.job.modelRef === group.modelRef &&
					row.job.surface === group.surface &&
					row.job.promptVariant === group.promptVariant,
			);
			const required =
				listLedgerEvaluationCases().filter(
					(row) => row.surface === group.surface,
				).length * 3;
			return {
				...group,
				excludedByContinuation: excluded(group),
				calls: selected.length,
				required,
				qualified:
					!excluded(group) &&
					selected.length === required &&
					selected.every((row) => row.grade?.passed),
				failures: selected
					.filter((row) => !row.grade?.passed)
					.map((row) => ({
						caseId: row.job.caseId,
						repetition: row.job.repetition,
						failures: row.grade?.failures,
					})),
			};
		}),
	};
}
