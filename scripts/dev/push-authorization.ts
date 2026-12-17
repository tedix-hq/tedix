import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { detachedGitEnv } from "../oss/git-env";

export type PushUpdate = { ref: string; before: string; after: string };
type Row = Record<string, unknown>;
type Read = (args: string[]) => unknown;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ZERO = "0".repeat(40);
const LANE_CREDENTIAL_EXPIRED = /This lane's Tedix credential expired/;
const LANE_RUN_ENDED = /This lane's run has ended/;
// Outlasts the 15-minute exchange stalls seen on the runner Mac.
const LANE_RENEWAL_WAIT_MS = 20 * 60_000;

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

function actor(auth: Row) {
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
	return { personal, loginId, identity, currentSession };
}

function currentWork(read: Read, workId: string) {
	// "context" also reads readiness and a lossy copy of the same
	// Attempt we must fetch in full below.
	const detail = row(read(["work", "get", workId, "--json"]));
	const work = row(detail.workItem ?? detail);
	const ledger = row(
		read(["work", "attempts", workId, "--limit", "1", "--json"]),
	);
	if (!Array.isArray(ledger.data) || ledger.data.length !== 1)
		throw new Error(`${workId}: no current Attempt`);
	const attempt = row(ledger.data[0]);
	return { work, attempt };
}

type PeerInputs = { auth: Row; work: Row; attempt: Row };

function deniedCommit(sha: string, error: unknown) {
	const reason = error instanceof Error ? error.message : String(error);
	return new Error(`authorization failed for ${sha}: ${reason}`);
}

/** No local Attempt cache, bot exemption, or offline fallback can authorize a push. */
export function authorizePush(
	root: string,
	updates: PushUpdate[],
	read: Read,
	now = Date.now,
	peers = new Map<string, PeerInputs>(),
): string[] {
	// A train's peers answer for themselves; read this process's login only
	// for a commit it authorizes.
	let local: ReturnType<typeof actor> | undefined;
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
		if (update.ref.startsWith("refs/tags/cli-v"))
			// The ship dispatcher tags certified main; nobody pushes CLI releases.
			throw new Error(
				"CLI release tags are created automatically from certified main; do not push cli-v tags",
			);
		const commits = update.ref.startsWith("refs/tags/")
			? [tip]
			: git(root, [
					"rev-list",
					update.before === ZERO ? tip : `${update.before}..${tip}`,
				])
					.split("\n")
					.filter(Boolean);
		for (const sha of commits) {
			try {
				const workId = trailer(root, sha, "Work-Item");
				const session = trailer(root, sha, "Agent-Session");
				if (!UUID.test(workId) || !/^[a-z][a-z0-9-]*:\S+$/.test(session))
					throw new Error(`${sha}: invalid Work or session trailer`);
				const peer = peers.get(sha);
				const { personal, loginId, identity, currentSession } = peer
					? actor(peer.auth)
					: (local ??= actor(row(read(["auth", "status", "--json"]))));
				const { work, attempt } = peer ?? currentWork(read, workId);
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
				expiries.push(Date.parse(String(attempt.expiresAt)));
				receipts.push(
					`${update.ref} ${sha}: authorized push by Attempt ${attempt.id}`,
				);
			} catch (error) {
				if (peers.size) throw deniedCommit(sha, error);
				throw error;
			}
		}
	}
	if (expiries.some((expiry) => expiry <= now()))
		throw new Error("A matching Work Attempt expired during authorization");
	return receipts;
}

function pushSelectors(root: string) {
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
	return { organization, workspace };
}

/**
 * Whether this waiting lane's own CLI reports that its run has ended. Only
 * that explicit answer counts; a slow or failed read keeps the lane queued.
 */
export async function laneRunEnded(
	lane: { cwd: string; head: string },
	timeoutMs = 30_000,
): Promise<boolean> {
	try {
		const { organization, workspace } = pushSelectors(lane.cwd);
		const workId = trailer(lane.cwd, lane.head, "Work-Item");
		if (!UUID.test(workId)) return false;
		const child = Bun.spawn(
			[
				"tedix",
				"--organization",
				organization,
				"--workspace",
				workspace,
				...["work", "get", workId, "--json"],
			],
			{
				cwd: homedir(),
				env: detachedGitEnv(),
				stdout: "pipe",
				stderr: "pipe",
				timeout: timeoutMs,
			},
		);
		const [out, err, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return code !== 0 && LANE_RUN_ENDED.test(out + err);
	} catch {
		return false;
	}
}

function liveReader(root: string) {
	const { organization, workspace } = pushSelectors(root);
	const read: Read = (command) => {
		// A failed read is retried for up to three minutes, which outlasts
		// the core database's stalls. Under those stalls the backend also
		// answers "not found" or times out, so the read is only refused once
		// the window ends; the last answer is printed with the refusal. A
		// successful read that denies the push still refuses at once.
		let giveUpAt = Date.now() + 180_000;
		let renewalWaitEnds: number | undefined;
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
				command[1] === "get" &&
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
			// The CLI says "expired" only while the dispatcher still tries to
			// renew this lane, which a slow exchange can delay for many minutes.
			// Keep the lane's place instead of refusing a live run's push; once
			// the dispatcher stops renewing, the CLI reports the run ended.
			if (LANE_CREDENTIAL_EXPIRED.test(failure)) {
				renewalWaitEnds ??= Date.now() + LANE_RENEWAL_WAIT_MS;
				giveUpAt = Math.max(giveUpAt, renewalWaitEnds);
			}
			// A credential unrenewed for minutes belongs to a stopped run, whose
			// command can outlive it in this queue; no wait revives it.
			if (LANE_RUN_ENDED.test(failure)) giveUpAt = Date.now();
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
	return { read, workspace, organization };
}

function lockTickets(lockFile: string): string[] {
	const lock = JSON.parse(readFileSync(lockFile, "utf8"));
	if (!lock.train || !Array.isArray(lock.lanes))
		throw new Error("No running push train");
	process.kill(lock.pid, 0);
	return lock.lanes;
}

/**
 * The waiting queue process owns its CLI environment, including any isolated
 * credential store. Only answer for its own single-commit cherry-pick while
 * selected. Never send credentials or accept a command from the holder.
 */
export function serveLaneAuthorization(
	lane: {
		cwd: string;
		head: string;
		base: string;
		agentSession?: string;
		authSocket?: string;
	},
	ticket: string,
	lockFile: string,
) {
	const { cwd, head, base } = lane;
	try {
		if (git(cwd, ["show", "-s", "--format=%P", head]) !== base) return;
		const { read, workspace, organization } = liveReader(cwd);
		if (!lane.agentSession && process.env.TEDIX_EXTERNAL_AGENT) {
			// A native harness can supply the session to the CLI implicitly.
			const auth = row(read(["auth", "status", "--json"]));
			const key = row(
				row(auth.externalAgent).currentSession,
			).externalSessionKey;
			if (typeof key === "string") lane.agentSession = key;
		}
		if (
			!lane.agentSession ||
			trailer(cwd, head, "Agent-Session") !== lane.agentSession
		)
			return;
		const dir = mkdtempSync(join(tmpdir(), "push-"));
		process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
		const unix = join(dir, `auth-${process.pid}.sock`);
		Bun.serve({
			unix,
			fetch(request, server) {
				server.timeout(request, 0); // The CLI bounds each live read.
				try {
					const after = new URL(request.url).pathname.slice(1);
					if (
						!/^[a-f0-9]{40}$/.test(after) ||
						request.headers.get("workspace") !== workspace ||
						request.headers.get("organization") !== organization ||
						!lockTickets(lockFile).slice(1).includes(ticket)
					)
						throw new Error("Not this runner's active train");
					const before = git(cwd, ["show", "-s", "--format=%P", after]);
					const message = (sha: string) =>
						git(cwd, ["show", "-s", "--format=%an%n%ae%n%B", sha]);
					if (
						!/^[a-f0-9]{40}$/.test(before) ||
						message(head) !== message(after) ||
						git(cwd, [
							"merge-tree",
							"--write-tree",
							`--merge-base=${base}`,
							before,
							head,
						]) !== git(cwd, ["rev-parse", `${after}^{tree}`])
					)
						throw new Error("Candidate does not match the queued commit");
					const workId = trailer(cwd, head, "Work-Item");
					if (!UUID.test(workId)) throw new Error("Invalid Work trailer");
					const auth = row(read(["auth", "status", "--json"]));
					const { loginId, identity, currentSession } = actor(auth);
					const { work, attempt } = currentWork(read, workId);
					// The hook applies the same checks to every commit. Return only
					// the fields it checks, never a cached verdict or CLI profile.
					return Response.json({
						ticket,
						head,
						after,
						auth: {
							wouldUse: auth.wouldUse,
							storedLogin: { loginId },
							externalAgent: {
								configured: identity.configured,
								key: identity.key,
								principalId: identity.principalId,
								organizationId: identity.organizationId,
								currentSession: {
									externalSessionKey: currentSession.externalSessionKey,
								},
							},
						},
						work: {
							id: work.id,
							orgId: work.orgId,
							disposition: work.disposition,
						},
						attempt: {
							id: attempt.id,
							runtimeState: attempt.runtimeState,
							outcome: attempt.outcome,
							finishedAt: attempt.finishedAt,
							executorType: attempt.executorType,
							executorId: attempt.executorId,
							externalSessionKey: attempt.externalSessionKey,
							expiresAt: attempt.expiresAt,
						},
					});
				} catch (error) {
					return new Response(String(error), { status: 403 });
				}
			},
		});
		lane.authSocket = unix;
	} catch {
		// If we cannot serve the other process, keep the ordinary hook path.
	}
}

/** Asks a queued lane's own process for its authorization, as the hook does. */
async function laneInputs(
	lane: { head: string; authSocket?: string },
	ticket: string,
	after: string,
	reader: ReturnType<typeof liveReader>,
	signal?: AbortSignal,
): Promise<PeerInputs> {
	if (typeof lane.authSocket !== "string")
		throw new Error("Push train session mismatch");
	const response = await fetch(`http://localhost/${after}`, {
		unix: lane.authSocket,
		headers: {
			workspace: reader.workspace,
			organization: reader.organization,
		},
		redirect: "error",
		signal,
	});
	if (!response.ok) throw new Error(await response.text());
	const result = row(await response.json());
	if (
		result.ticket !== ticket ||
		result.head !== lane.head ||
		result.after !== after
	)
		throw new Error("Invalid push train authorization");
	return {
		auth: row(result.auth),
		work: row(result.work),
		attempt: row(result.attempt),
	};
}

export const ADMISSION_ANSWER_MS = 30_000;

/**
 * Before a train's gates: whether a queued lane's own process still
 * authorizes its unchanged commit. `late` means it did not answer in time.
 */
export async function checkQueuedLane(
	root: string,
	ticket: string,
	lane: { head: string; base: string; authSocket?: string },
	timeoutMs = ADMISSION_ANSWER_MS,
): Promise<{ denied?: string; late?: true }> {
	try {
		const reader = liveReader(root);
		const inputs = await laneInputs(
			lane,
			ticket,
			lane.head,
			reader,
			AbortSignal.timeout(timeoutMs),
		);
		authorizePush(
			root,
			[{ ref: "refs/heads/main", before: lane.base, after: lane.head }],
			reader.read,
			Date.now,
			new Map([[lane.head, inputs]]),
		);
		return {};
	} catch (error) {
		if (error instanceof DOMException && error.name === "TimeoutError")
			return { late: true };
		return { denied: error instanceof Error ? error.message : String(error) };
	}
}

/** Git's update determines the exact commits. The queue only routes each
 * authorization to its submitting process, afresh on both hook passes. */
async function authorizeTrain(
	root: string,
	updates: PushUpdate[],
	reader: ReturnType<typeof liveReader>,
	peers: Row,
) {
	const common = resolve(root, git(root, ["rev-parse", "--git-common-dir"]));
	const update = updates[0];
	if (
		updates.length !== 1 ||
		!update ||
		update.ref !== "refs/heads/main" ||
		!/^push-train-/.test(basename(root)) ||
		dirname(root) !== join(dirname(common), ".worktrees") ||
		![update.before, update.after].every(
			(sha) => /^[a-f0-9]{40}$/.test(sha) && sha !== ZERO,
		)
	)
		throw new Error("Invalid push train update");
	const tickets = lockTickets(join(common, "push-queue.lock")).slice(1);
	const inputs = new Map<string, PeerInputs>();
	await Promise.all(
		Object.entries(peers).map(async ([sha, ticket]) => {
			if (
				!/^[a-f0-9]{40}$/.test(sha) ||
				typeof ticket !== "string" ||
				!/^\d+-\d+$/.test(ticket) ||
				!tickets.includes(ticket)
			)
				throw new Error("Unknown push train ticket");
			try {
				const pid = Number(ticket.split("-")[1]);
				process.kill(pid, 0);
				const lane = JSON.parse(
					readFileSync(join(common, "push-queue", ticket), "utf8"),
				);
				if (
					typeof lane.authSocket !== "string" ||
					basename(lane.authSocket) !== `auth-${pid}.sock` ||
					lane.branch !== null ||
					trailer(root, sha, "Agent-Session") !== lane.agentSession
				)
					throw new Error("Push train session mismatch");
				inputs.set(
					sha,
					await laneInputs(
						lane,
						ticket,
						sha,
						reader,
						AbortSignal.timeout(ADMISSION_ANSWER_MS),
					),
				);
			} catch (error) {
				throw deniedCommit(sha, error);
			}
		}),
	);
	return authorizePush(root, updates, reader.read, Date.now, inputs);
}

if (import.meta.main) {
	try {
		const root = process.cwd();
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
		const reader = liveReader(root);
		const peers = process.env.TEDIX_PUSH_TRAIN_PEERS;
		const receipts = peers
			? await authorizeTrain(root, updates, reader, row(JSON.parse(peers)))
			: authorizePush(root, updates, reader.read);
		for (const receipt of receipts) console.error(`pre-push: ${receipt}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// The queue reads this line back into the push result and retry record.
		console.error(
			message.startsWith("authorization failed for ")
				? `pre-push: ${message}`
				: `pre-push: Work authorization refused: ${message}`,
		);
		process.exit(1);
	}
}
