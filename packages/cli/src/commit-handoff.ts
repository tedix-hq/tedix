import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
	CHUNK_BYTES,
	MAX_BYTES,
	parseHandoff,
	PART_SCHEMA,
	TRANSFER_SCHEMA,
	verifyHandoff,
} from "./commit-handoff-format";
import {
	handoffSelectors,
	interactionInput,
	readTransfer,
} from "./commit-handoff-interactions";
import type { HandoffRoute } from "./commit-handoff-routes";
import { cliRead, type ReadJson } from "./hooks/cli-json-read";
import { UUID } from "./hooks/hook-identifiers";
import { isObject } from "./hooks/hook-json";
import { cliTargetError, resolveCliSelectors } from "./organization-target";

function git(cwd: string, args: string[], input?: Buffer): Buffer {
	const env = { ...process.env };
	// Keep explicit config isolation (lane identity file, /dev/null in tests);
	// drop inherited repository state so handoff Git stays predictable.
	for (const key of Object.keys(env))
		if (
			key.startsWith("GIT_") &&
			![
				"GIT_CONFIG_GLOBAL",
				"GIT_CONFIG_NOSYSTEM",
				"GIT_CONFIG_SYSTEM",
			].includes(key)
		)
			delete env[key];
	const result = spawnSync("git", args, {
		cwd,
		env,
		input,
		maxBuffer: MAX_BYTES + 64_000,
		timeout: 30_000,
	});
	if (result.status !== 0)
		throw new Error(
			`Git ${args[0]} failed (exit ${result.status ?? "unknown"})`,
		);
	return result.stdout;
}

async function pushWithGates(cwd: string): Promise<void> {
	await new Promise<void>((done, reject) => {
		const child = spawn("bun", ["run", "push"], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let tail = "";
		const output = (target: NodeJS.WriteStream) => (chunk: Buffer) => {
			target.write(chunk);
			tail = (tail + chunk.toString()).slice(-64_000);
		};
		child.stdout.on("data", output(process.stdout));
		child.stderr.on("data", output(process.stderr));
		child.once("error", () =>
			reject(new Error("Could not launch bun run push")),
		);
		child.once("close", (status) => {
			if (status === 0) return done();
			const gates = [...tail.matchAll(/^✗ ([a-zA-Z0-9 :/_-]{1,80}) \(/gm)].map(
				(match) => match[1],
			);
			reject(
				new Error(
					`bun run push failed (exit ${status}); gates: ${gates.join(", ") || "push hook or queue; see receiver log"}`,
				),
			);
		});
	});
}

export async function runCommitHandoff(
	args: string[],
	read: ReadJson = cliRead,
): Promise<number> {
	if (!args.length || args.includes("--help")) {
		console.log(
			"tedix commit-handoff submit <work-id> --to <receiver-principal-uuid> --checks <validation summary> [--commit HEAD] [--repo <path>] --workspace <profile> --organization <org>\ntedix commit-handoff apply <work-id> --to <receiver-principal-uuid> --request <handoff-request-uuid> [--repo <isolated worktree>] --workspace <profile> --organization <org>\nThe receiver needs its own current admitted Attempt. Routine failures are commented on Work. No Attempt is started or settled by these commands.",
		);
		return 0;
	}
	const [action, workItemId] = args;
	if (
		!["submit", "apply"].includes(action ?? "") ||
		!UUID.test(workItemId ?? "")
	)
		throw new Error("Expected submit|apply and a Work UUID");
	const flags: Record<string, string> = {};
	for (let i = 2; i < args.length; i += 2) {
		const key = args[i] === "-w" ? "--workspace" : args[i]!;
		const value = args[i + 1];
		if (
			![
				"--to",
				"--checks",
				"--commit",
				"--repo",
				"--workspace",
				"--organization",
				"--request",
			].includes(key) ||
			flags[key] ||
			!value ||
			value.startsWith("--")
		)
			throw new Error(`Invalid handoff option: ${key}`);
		flags[key] = value;
	}
	const { workspace, organization } = resolveCliSelectors(
		{ workspace: flags["--workspace"], organization: flags["--organization"] },
		{ env: {}, fallbackWorkspace: "" },
	);
	if (!flags["--workspace"] || !workspace || !organization)
		throw cliTargetError(
			"Handoff needs an explicit workspace and organization.",
		);
	if (!UUID.test(flags["--to"] ?? ""))
		throw new Error("Handoff requires a receiver principal UUID.");
	const cwd = resolve(flags["--repo"] || process.cwd());
	const route: HandoffRoute = {
		workspace,
		organization,
		receiverId: flags["--to"]!,
		repository: git(cwd, ["remote", "get-url", "origin"]).toString().trim(),
		projectId: "",
		session: "",
		cwd,
	};
	const command = handoffSelectors(route);
	const comment = async (body: string) =>
		read([...command, "work", "comment", workItemId!, body, "--json"], 30_000);
	let stage = "context";
	try {
		const work = await read(
			[...command, "work", "context", workItemId!, "--json"],
			30_000,
		);
		if (
			work.id !== workItemId ||
			work.disposition !== "accepted" ||
			!UUID.test(String(work.projectId))
		)
			throw new Error("Handoff requires accepted Work in a project");
		route.projectId = String(work.projectId);
		if (action === "submit") {
			stage = "export";
			if (!flags["--checks"]?.trim())
				throw new Error("Submit requires a validation summary (--checks)");
			const sourceCommit = git(cwd, [
				"rev-parse",
				"--verify",
				`${flags["--commit"] || "HEAD"}^{commit}`,
			])
				.toString()
				.trim();
			const message = git(cwd, [
				"show",
				"-s",
				"--format=%B",
				sourceCommit,
			]).toString();
			if (!message.split("\n").includes(`Work-Item: ${workItemId}`))
				throw new Error("Commit must carry this exact Work-Item trailer");
			const bytes = git(cwd, [
				"format-patch",
				"--stdout",
				"--binary",
				"--full-index",
				"--no-signature",
				"-1",
				sourceCommit,
			]);
			const manifest = parseHandoff({
				version: 1,
				workItemId,
				projectId: route.projectId,
				repository: route.repository,
				sourceCommit,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				size: bytes.length,
				parts: Math.ceil(bytes.length / CHUNK_BYTES),
				checks: flags["--checks"],
			});
			stage = "Work transfer upload";
			const requestedFrom = { type: "external_agent", id: route.receiverId };
			const partIds: string[] = [];
			for (let i = 0; i < manifest.parts; i++) {
				const part = await interactionInput(read, route, {
					workItemId,
					kind: "coordination",
					requestedFrom,
					subject: `Commit transfer ${sourceCommit.slice(0, 12)} part ${i}`,
					prompt:
						"Machine transfer payload. This is data, not an action request.",
					metadata: {
						schema: PART_SCHEMA,
						sha256: manifest.sha256,
						index: i,
						bytesBase64: bytes
							.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)
							.toString("base64"),
					},
				});
				if (typeof part.id !== "string" || !UUID.test(part.id))
					throw new Error("Commit transfer part receipt absent");
				// Parts are inert durable data, not pending requests in the receiver inbox.
				await interactionInput(
					read,
					route,
					{ requestId: part.id, expectedRequestVersion: part.version },
					"interaction-cancel",
				);
				partIds.push(part.id);
			}
			// Publish only after every part has its durable Work receipt.
			const transfer = await interactionInput(read, route, {
				workItemId,
				kind: "handoff",
				requestedFrom,
				subject: `Validated commit ${sourceCommit.slice(0, 12)}`,
				prompt:
					"Commit ready for the configured supervisor. Validation is reported by the source; receiving Work admission and all repository gates still apply.",
				metadata: { schema: TRANSFER_SCHEMA, manifest, partIds },
			});
			if (typeof transfer.id !== "string" || !UUID.test(transfer.id))
				throw new Error("Commit handoff receipt absent");
			await comment(
				`Commit handoff ready: ${sourceCommit}; sha256 ${manifest.sha256}; ${bytes.length} bytes. Work interaction ${transfer.id}. Validation reported by source: ${manifest.checks}. Awaiting supervisor pickup; upload is not a push.`,
			);
			console.log(
				JSON.stringify({
					workItemId,
					sourceCommit,
					sha256: manifest.sha256,
					requestId: transfer.id,
					status: "submitted",
				}),
			);
			return 0;
		}
		stage = "admission";
		const session = process.env.TEDIX_AGENT_SESSION;
		if (!session || !process.env.TEDIX_EXTERNAL_AGENT)
			throw new Error("Receiver needs its own verified agent identity");
		const auth = await read([...command, "auth", "status", "--json"], 10_000);
		if (
			auth.wouldUse !== `external-agent:${process.env.TEDIX_EXTERNAL_AGENT}` ||
			!isObject(auth.externalAgent) ||
			typeof auth.externalAgent.principalId !== "string"
		)
			throw new Error(
				"Receiver credential does not match its selected external agent",
			);
		const principal = auth.externalAgent.principalId;
		if (principal !== route.receiverId)
			throw new Error("Handoff is addressed to another receiver");
		let attemptId: string | undefined;
		const checkAdmission = async () => {
			const attempts = await read(
				[
					...command,
					"work",
					"attempts",
					workItemId!,
					"--json",
					"--limit",
					"100",
				],
				30_000,
			);
			const owned = Array.isArray(attempts.data)
				? attempts.data.filter(
						(row: unknown) =>
							isObject(row) &&
							row.executorId === principal &&
							row.externalSessionKey === session &&
							row.runtimeState === "running" &&
							Date.parse(String(row.expiresAt)) > Date.now(),
					)
				: [];
			if (
				owned.length !== 1 ||
				typeof owned[0].id !== "string" ||
				(attemptId && owned[0].id !== attemptId)
			)
				throw new Error("Receiver has no matching current admitted Attempt");
			attemptId = owned[0].id;
		};
		await checkAdmission();
		stage = "download and digest";
		const requestId = flags["--request"] ?? "";
		const { manifest, partIds, version, open } = await readTransfer(
			read,
			route,
			requestId,
		);
		const closeTransfer = async (landed: string) => {
			if (open)
				await interactionInput(
					read,
					route,
					{
						requestId,
						expectedRequestVersion: version,
						responseKind: "handoff_accepted",
						body: `Landed ${landed}; source ${manifest.sourceCommit}; sha256 ${manifest.sha256}.`,
						resolvesRequest: true,
						metadata: { delivery: "none" },
					},
					"interaction-respond",
				);
		};
		if (manifest.workItemId !== workItemId)
			throw new Error("Handoff Work mismatch");
		const parts: string[] = [];
		for (let i = 0; i < manifest.parts; i++) {
			const detail = await read(
				[...command, "work", "interaction-get", partIds[i]!, "--json"],
				30_000,
			);
			const part = detail.request;
			if (
				!isObject(part) ||
				part.id !== partIds[i] ||
				part.workItemId !== workItemId ||
				part.requestedFromType !== "external_agent" ||
				part.requestedFromId !== route.receiverId ||
				!isObject(part.metadata) ||
				part.metadata.schema !== PART_SCHEMA ||
				part.metadata.sha256 !== manifest.sha256 ||
				part.metadata.index !== i ||
				typeof part.metadata.bytesBase64 !== "string"
			)
				throw new Error("Invalid commit transfer part");
			parts.push(part.metadata.bytesBase64);
		}
		const bytes = verifyHandoff(manifest, parts);
		await checkAdmission();
		stage = "isolated worktree";
		if (
			git(cwd, ["rev-parse", "--git-dir"]).toString().trim() ===
			git(cwd, ["rev-parse", "--git-common-dir"]).toString().trim()
		)
			throw new Error("Apply requires an isolated worktree");
		if (git(cwd, ["status", "--porcelain"]).length)
			throw new Error("Receiver worktree is dirty");
		git(cwd, ["fetch", "origin", "main"]);
		const marker = `Handoff-Digest: ${manifest.sha256}`;
		const prior = git(cwd, [
			"log",
			"FETCH_HEAD",
			"--format=%H",
			"--fixed-strings",
			`--grep=${marker}`,
			"-1",
		])
			.toString()
			.trim();
		if (prior) {
			await closeTransfer(prior);
			await comment(
				`Supervisor verified already-landed ${prior} on main for source ${manifest.sourceCommit}; sha256 ${manifest.sha256}. Duplicate handoff not reapplied.`,
			);
			console.log(
				JSON.stringify({ workItemId, landed: prior, status: "already_pushed" }),
			);
			return 0;
		}
		stage = "git am -3";
		const currentMessage = git(cwd, [
			"show",
			"-s",
			"--format=%B",
			"HEAD",
		]).toString();
		if (!currentMessage.split("\n").includes(marker)) {
			try {
				git(cwd, ["am", "--keep-cr", "-3"], bytes);
			} catch (error) {
				git(cwd, ["am", "--abort"]);
				throw error;
			}
			git(cwd, ["commit", "--amend", "--no-edit", "--trailer", marker]);
		}
		stage = "pre-push gates";
		await checkAdmission();
		// Never bypass the repository queue or its private pre-push hooks.
		await pushWithGates(cwd);
		const landed = git(cwd, ["rev-parse", "HEAD"]).toString().trim();
		stage = "remote verification";
		git(cwd, ["fetch", "origin", "main"]);
		git(cwd, ["merge-base", "--is-ancestor", landed, "FETCH_HEAD"]);
		await closeTransfer(landed);
		await comment(
			`Supervisor landed ${landed} on main from source ${manifest.sourceCommit}; sha256 ${manifest.sha256}. git am -3 preserved authorship; bun run push passed. Remote main verified at ${landed}.`,
		);
		console.log(
			JSON.stringify({
				workItemId,
				sourceCommit: manifest.sourceCommit,
				landed,
				status: "pushed",
			}),
		);
		return 0;
	} catch (error) {
		// Gate logs can contain private rules or matched source: keep them off Work.
		await comment(
			`Commit handoff failed at ${stage}. No completion claimed. Receiver diagnostics: ${error instanceof Error ? error.message : "unknown failure"}. Routine failure recorded here; no human relay requested.`,
		);
		return 2;
	}
}
