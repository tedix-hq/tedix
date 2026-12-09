import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { detachedGitEnv } from "../oss/git-env";
import { planCliRelease } from "../release/plan-cli-release";

export type PushUpdate = { ref: string; before: string; after: string };
type Row = Record<string, unknown>;
type Read = (args: string[]) => unknown;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ZERO = "0".repeat(40);

function row(value: unknown): Row {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Malformed Tedix authorization response");
	return value as Row;
}

function git(root: string, args: string[]): string {
	const result = spawnSync("git", args, {
		cwd: root,
		env: detachedGitEnv(),
		encoding: "utf8",
	});
	if (result.status !== 0)
		throw new Error(`Cannot read push authorization input: git ${args[0]}`);
	return result.stdout.trim();
}

function trailer(root: string, sha: string, name: string): string {
	const body = git(root, ["show", "-s", "--format=%B", sha]);
	const parsed = spawnSync("git", ["interpret-trailers", "--parse"], {
		cwd: root,
		env: detachedGitEnv(),
		encoding: "utf8",
		input: body,
	});
	if (parsed.status !== 0) throw new Error("Cannot parse commit trailers");
	const values = parsed.stdout
		.split("\n")
		.filter((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`));
	if (values.length !== 1)
		throw new Error(`${sha}: expected exactly one ${name} trailer`);
	return values[0]!.slice(name.length + 1).trim();
}

/** No local Attempt cache, bot exemption, or offline fallback can authorize a push. */
export function authorizePush(
	root: string,
	updates: PushUpdate[],
	read: Read,
	now = Date.now,
	/** Work whose live release Attempt authorizes a cli-v tag push. */
	releaseWorkId = "",
): string[] {
	const auth = row(read(["auth", "status", "--json"]));
	const personal = auth.wouldUse === "stored-login";
	const loginId = personal ? row(auth.storedLogin).loginId : null;
	if (personal && (typeof loginId !== "string" || !loginId.trim()))
		throw new Error("Push requires an authenticated stored login");
	const identity = personal ? {} : row(auth.externalAgent);
	const currentSession = personal ? {} : row(identity.currentSession);
	if (
		!personal &&
		(!identity.configured ||
			!identity.principalId ||
			!identity.organizationId ||
			auth.wouldUse !== `external-agent:${identity.key}`)
	)
		throw new Error("Push requires authenticated external-agent credentials");
	const receipts: string[] = [];
	const expiries: number[] = [];
	for (const update of updates) {
		if (
			![update.before, update.after].every((sha) =>
				/^[0-9a-f]{40}$/.test(sha),
			) ||
			!(
				update.ref === "refs/heads/main" ||
				/^refs\/tags\/(?:v|cli-v|plugin-v)/.test(update.ref)
			)
		)
			throw new Error("Invalid push authorization update");
		if (update.after === ZERO)
			throw new Error(
				"Work authorization does not permit deleting published refs",
			);
		if (update.ref.startsWith("refs/tags/") && update.before !== ZERO)
			throw new Error(
				"Work authorization does not permit rewriting release tags",
			);
		const tip = git(root, [
			"rev-parse",
			"--verify",
			`${update.after}^{commit}`,
		]);
		if (update.ref === "refs/heads/main" && update.before !== ZERO)
			git(root, ["merge-base", "--is-ancestor", update.before, tip]);
		if (update.ref.startsWith("refs/tags/cli-v")) {
			// A CLI tag names a certified main commit and carries no trailers.
			// The pusher's live release Attempt authorizes it.
			const tag = update.ref.slice("refs/tags/".length);
			if (!UUID.test(releaseWorkId))
				throw new Error(
					"CLI release tag push requires TEDIX_RELEASE_WORK_ITEM naming the release Work",
				);
			const plan = planCliRelease(root, tip, tag);
			if (!plan || plan.tag !== tag)
				throw new Error(
					`${tag} does not match the planned CLI release${plan ? ` ${plan.tag}` : ""}`,
				);
			if (personal) {
				const authorization = row(
					read([
						"work",
						"authorize-release",
						releaseWorkId,
						"--input",
						JSON.stringify({
							commitSha: tip,
							ref: update.ref,
							version: plan.version,
						}),
						"--json",
					]),
				);
				if (
					authorization.commitSha !== tip ||
					authorization.ref !== update.ref ||
					!UUID.test(String(authorization.attemptId)) ||
					!UUID.test(String(authorization.orgId)) ||
					typeof authorization.userId !== "string" ||
					!authorization.userId.trim() ||
					!(Date.parse(String(authorization.expiresAt)) > now())
				)
					throw new Error(
						"Personal release requires a live matching Work Attempt for this human and release",
					);
				expiries.push(Date.parse(String(authorization.expiresAt)));
				receipts.push(
					`${update.ref} ${tip}: authorized personal CLI release by Attempt ${authorization.attemptId}`,
				);
				continue;
			}
			const work = row(read(["work", "context", releaseWorkId, "--json"]));
			const ledger = row(
				read(["work", "attempts", releaseWorkId, "--limit", "1", "--json"]),
			);
			if (!Array.isArray(ledger.data) || ledger.data.length !== 1)
				throw new Error(`${releaseWorkId}: no current Attempt`);
			const attempt = row(ledger.data[0]);
			if (
				work.id !== releaseWorkId ||
				work.orgId !== identity.organizationId ||
				work.disposition !== "accepted" ||
				work.workKind !== "operations" ||
				attempt.runtimeState !== "running" ||
				attempt.outcome !== null ||
				attempt.finishedAt !== null ||
				attempt.executorType !== "external_agent" ||
				attempt.executorId !== identity.principalId ||
				!currentSession.externalSessionKey ||
				attempt.externalSessionKey !== currentSession.externalSessionKey ||
				!(Date.parse(String(attempt.expiresAt)) > now())
			)
				throw new Error(
					`${releaseWorkId}: CLI release tag requires a live release Attempt for this session on operations Work`,
				);
			expiries.push(Date.parse(String(attempt.expiresAt)));
			receipts.push(
				`${update.ref} ${tip}: authorized CLI release by Attempt ${attempt.id}`,
			);
			continue;
		}
		const commits = update.ref.startsWith("refs/tags/")
			? [tip]
			: git(root, [
					"rev-list",
					update.before === ZERO ? tip : `${update.before}..${tip}`,
				])
					.split("\n")
					.filter(Boolean);
		for (const sha of commits) {
			const workId = trailer(root, sha, "Work-Item");
			const session = trailer(root, sha, "Agent-Session");
			if (!UUID.test(workId) || !/^[a-z][a-z0-9-]*:\S+$/.test(session))
				throw new Error(`${sha}: invalid Work or session trailer`);
			const version = (revision: string) => {
				const result = spawnSync(
					"git",
					["show", `${revision}:packages/cli/package.json`],
					{
						cwd: root,
						env: detachedGitEnv(),
						encoding: "utf8",
					},
				);
				return result.status === 0
					? row(JSON.parse(result.stdout)).version
					: undefined;
			};
			const release =
				/^chore\(cli\): release\b/.test(
					git(root, ["show", "-s", "--format=%s", sha]),
				) || version(sha) !== version(`${sha}^`);
			if (personal && release) {
				if (trailer(root, sha, "Release-Work-Item") !== workId)
					throw new Error(
						"CLI release requires matching Release-Work-Item trailer",
					);
				const authorization = row(
					read([
						"work",
						"authorize-release",
						workId,
						"--input",
						JSON.stringify({
							commitSha: sha,
							ref: update.ref,
							version: version(sha),
						}),
						"--json",
					]),
				);
				if (
					authorization.commitSha !== sha ||
					authorization.ref !== update.ref ||
					!UUID.test(String(authorization.attemptId)) ||
					!UUID.test(String(authorization.orgId)) ||
					typeof authorization.userId !== "string" ||
					!authorization.userId.trim() ||
					session !== `human:${workId}` ||
					!(Date.parse(String(authorization.expiresAt)) > now())
				)
					throw new Error(
						"Personal release requires a live matching Work Attempt for this human and release",
					);
				expiries.push(Date.parse(String(authorization.expiresAt)));
				receipts.push(
					`${update.ref} ${sha}: authorized personal CLI release by Attempt ${authorization.attemptId}`,
				);
				continue;
			}
			const work = row(read(["work", "context", workId, "--json"]));
			const ledger = row(
				read(["work", "attempts", workId, "--limit", "1", "--json"]),
			);
			if (!Array.isArray(ledger.data) || ledger.data.length !== 1)
				throw new Error(`${workId}: no current Attempt`);
			const attempt = row(ledger.data[0]);
			// Stored-login reads use the selected organization and its Work access rules.
			const matchesExecutor = personal
				? (attempt.executorType === "external_agent" &&
						attempt.externalSessionKey === session) ||
					(attempt.executorType === "human" &&
						attempt.executorId === loginId &&
						session === `human:${workId}`)
				: attempt.executorType === "external_agent" &&
					attempt.executorId === identity.principalId &&
					attempt.externalSessionKey === session &&
					currentSession.externalSessionKey === session;
			if (
				work.id !== workId ||
				(!personal && work.orgId !== identity.organizationId) ||
				work.disposition !== "accepted" ||
				attempt.runtimeState !== "running" ||
				attempt.outcome !== null ||
				attempt.finishedAt !== null ||
				!matchesExecutor ||
				!(Date.parse(String(attempt.expiresAt)) > now())
			)
				throw new Error(
					`${workId}: push requires a live matching Work Attempt for ${session}`,
				);
			if (
				release &&
				(work.workKind !== "operations" ||
					trailer(root, sha, "Release-Work-Item") !== workId)
			)
				throw new Error(
					`${workId}: CLI release requires dedicated operations Work and matching Release-Work-Item trailer`,
				);
			expiries.push(Date.parse(String(attempt.expiresAt)));
			receipts.push(
				`${update.ref} ${sha}: authorized ${release ? "CLI release" : "push"} by Attempt ${attempt.id}`,
			);
		}
	}
	if (expiries.some((expiry) => expiry <= now()))
		throw new Error("A matching Work Attempt expired during authorization");
	return receipts;
}

if (import.meta.main) {
	try {
		const root = process.cwd();
		const config = (key: string) =>
			spawnSync("git", ["config", "--get", key], {
				cwd: root,
				env: detachedGitEnv(),
				encoding: "utf8",
			}).stdout.trim();
		const organization =
			process.env.TEDIX_PUSH_ORGANIZATION || config("tedix.pushOrganization");
		const workspace =
			process.env.TEDIX_PUSH_WORKSPACE || config("tedix.pushWorkspace");
		if (!organization || !workspace)
			throw new Error(
				"Set tedix.pushOrganization and tedix.pushWorkspace for live push authorization",
			);
		const args = process.argv.slice(2);
		if (!args.length || args.length % 3)
			throw new Error("Expected <remote-ref> <before-sha> <after-sha> updates");
		const updates: PushUpdate[] = [];
		for (let i = 0; i < args.length; i += 3)
			updates.push({
				ref: args[i]!,
				before: args[i + 1]!,
				after: args[i + 2]!,
			});
		const read: Read = (command) => {
			// A failed read is retried for up to three minutes, which outlasts
			// the core database's stalls. Under those stalls the backend also
			// answers "not found" or times out, so the read is only refused once
			// the window ends; the last answer is printed with the refusal. A
			// successful read that denies the push still refuses at once.
			const giveUpAt = Date.now() + 180_000;
			let args = command;
			for (let attempt = 1; ; attempt += 1) {
				const result = spawnSync(
					"tedix",
					["--organization", organization, "--workspace", workspace, ...args],
					{
						cwd: homedir(),
						env: detachedGitEnv(),
						encoding: "utf8",
						timeout: 30_000,
					},
				);
				if (result.status === 0) return JSON.parse(result.stdout);
				const failure = (result.stdout ?? "") + (result.stderr ?? "");
				if (
					args === command &&
					command[0] === "work" &&
					command[1] === "context" &&
					/Reference not found: #\/\$defs\//.test(failure)
				) {
					// The native result schema can fail before returning the Work.
					// Read the same Work using the same login and organization.
					const input = JSON.stringify({
						id: command[2],
						detail: "full",
						_fields: [
							"workItem.id",
							"workItem.orgId",
							"workItem.disposition",
							"workItem.workKind",
						],
					});
					args = [
						"code",
						`async () => {
							const { results } = await discover.search({ query: "get_work_items_by_id", limit: 8 });
							const tool = results.find((entry) => entry.callable === "work.get_work_items_by_id" || entry.callable === "tedix.get_work_items_by_id");
							if (!tool?.authorized) throw Error("Work read not authorized");
							const result = tool.callable === "work.get_work_items_by_id"
								? await work.get_work_items_by_id(${input})
								: await tedix.get_work_items_by_id({ args: ${input} });
							return result.workItem;
						}`,
						"--json",
					];
					continue;
				}
				const pause = Math.min(3_000 * attempt, 15_000);
				if (Date.now() + pause >= giveUpAt) {
					const last =
						result.status === null
							? "no answer within 30 s"
							: `${result.stdout ?? ""}${result.stderr ?? ""}`
									.replace(/\s+/g, " ")
									.trim()
									.slice(0, 240);
					throw new Error(
						`Tedix ${command.slice(0, 2).join(" ")} unavailable after ${attempt} tries (last: ${last}); push refused`,
					);
				}
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
			}
		};
		for (const receipt of authorizePush(
			root,
			updates,
			read,
			Date.now,
			process.env.TEDIX_RELEASE_WORK_ITEM || config("tedix.releaseWorkItem"),
		))
			console.error(`pre-push: ${receipt}`);
	} catch (error) {
		console.error(
			`pre-push: ${error instanceof Error ? error.message : error}`,
		);
		process.exit(1);
	}
}
