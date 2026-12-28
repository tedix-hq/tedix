import { computer } from "./computer";
import { existsSync, mkdirSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { signInAgentAccount } from "./setup-agent-account";
import { sharedProfile } from "./cli-profiles";
import { harnessPath, harnessTarget } from "./harness-target";
import { readRunners } from "./runners-file";
import {
	cancelled,
	must,
	saveSettings,
	settings,
	steps,
	stops,
	tedix,
} from "./setup-runtime";
import { agentStatus, readAgentStatus } from "./setup-routing-status";
import { step } from "./setup-step";
import {
	activeProfile,
	loginIdentity,
	organization,
	readSignIn,
	signedIn,
	signInOnMac,
	tasksAllowed,
} from "./setup-sign-ins";
import { type Tool, TOOLS } from "./setup-tool-specs";
import { toolRows } from "./setup-tools";
import { configDir, run } from "./shell";

export function projectFolder(): string | undefined {
	const saved = settings();
	const org = organization();
	return org ? saved.organizationRepos?.[org] : saved.repo;
}

export function saveProjectFolder(repo: string): void {
	const org = organization();
	if (org)
		saveSettings({
			organizationRepos: { ...settings().organizationRepos, [org]: repo },
		});
	else saveSettings({ repo });
}

/** A folder that holds a Git checkout: what code tasks work in. */
export const isCodeProject = (folder: string) =>
	existsSync(join(folder, ".git")) || existsSync(join(folder, "HEAD"));

function runnerEnrollmentKey(tool: Tool): string | undefined {
	const profile = activeProfile;
	if (signedIn && loginIdentity && profile && !sharedProfile(profile))
		return JSON.stringify([loginIdentity, profile.org, tool.executor]);
}

function setRunnerEnrollmentPending(key: string, pending: boolean): void {
	const keys = new Set(settings().pendingRunnerEnrollments);
	if (keys.has(key) === pending) return;
	if (pending) keys.add(key);
	else keys.delete(key);
	saveSettings({ pendingRunnerEnrollments: [...keys] });
}

/** Reopening Desktop retries the signed-in account's existing approval on this Mac. */
export async function resumeTaskEnrollments(
	startRunnersIfStopped: () => Promise<void>,
): Promise<void> {
	const pending = settings().pendingRunnerEnrollments;
	if (!pending?.length) return;
	for (const tool of TOOLS) {
		const key = runnerEnrollmentKey(tool);
		if (key && pending.includes(key) && harnessTarget(tool.id).command)
			await enableTasks(tool, startRunnersIfStopped);
	}
}

const agentSignedOut = (tool: Tool) =>
	toolRows(agentStatus).find((row) => row.id === tool.id)?.account ===
	"signed-out";

/**
 * Everything between choosing an app and the first task: the agent's
 * own sign-in when it is signed out, this Mac's authorization, the approval
 * and the runner. `openBrowser` shows the approval to the person who pressed
 * the button; a resumed enrollment has nobody waiting and opens nothing.
 */
export async function enableTasks(
	tool: Tool,
	startRunnersIfStopped: () => Promise<void>,
	openBrowser?: (url: string) => Promise<void>,
): Promise<void> {
	const resuming = !openBrowser;
	const { command, desktop } = harnessTarget(tool.id);
	const toolName = desktop ?? tool.name;
	const probeEnv = command
		? { PATH: [dirname(command), harnessPath()].join(delimiter) }
		: undefined;
	const runKey = `run:${tool.executor}`;
	if (
		steps["sign-in"]?.working ||
		Object.entries(steps).some(
			([key, ran]) => key.startsWith("run:") && ran.working,
		)
	)
		return;
	await step(runKey, async (say) => {
		if (!command) throw new Error(`Open ${toolName}, then check again.`);
		if (!resuming && agentSignedOut(tool)) {
			say(`Checking your ${toolName} sign-in…`);
			// The last look may be older than a sign-in made in the agent itself.
			await readAgentStatus();
			if (agentSignedOut(tool)) {
				if (!tool.accountSignIn)
					throw new Error(`Sign in to ${toolName}, then try again.`);
				say(`Finish signing in to ${toolName} in your browser…`);
				await signInAgentAccount(
					tool.accountSignIn,
					command,
					runKey,
					(line) => {
						const address = line.match(/https:\/\/\S+/)?.[0];
						if (address) say(address);
					},
				);
				delete stops[runKey];
				delete steps[runKey]!.address;
				void readAgentStatus();
			}
		}
		await readSignIn();
		const previous = activeProfile;
		// Asking again is how a person changes a sign-in that allows no tasks.
		if (
			(!signedIn || !previous || sharedProfile(previous) || !tasksAllowed) &&
			!resuming
		)
			// Settings → This Mac shows this sign-in's result, whichever button
			// started it and whether or not the rest of this step succeeds.
			steps["sign-in"] = {
				done: await signInOnMac(runKey, say, {
					org: previous?.org ?? settings().organization,
				}),
			};
		const profile = activeProfile;
		const enrollment = runnerEnrollmentKey(tool);
		if (
			resuming &&
			(!enrollment ||
				!settings().pendingRunnerEnrollments?.includes(enrollment))
		)
			return "";
		if (!profile || !enrollment)
			throw new Error("Sign in again and choose an organization to work with.");
		if (!tasksAllowed)
			throw new Error(
				`This ${computer} is signed in but can't do tasks yet, because the access you approved doesn't include Run tasks. Try again and choose Run tasks on both pages in your browser.`,
			);
		const orgLabel = profile.name;
		steps[runKey]!.organization = profile.org;
		const selectors = [
			"--workspace",
			profile.name,
			"--organization",
			profile.org,
		];
		setRunnerEnrollmentPending(enrollment, true);
		const stopWaiting = () => setRunnerEnrollmentPending(enrollment, false);
		const enrollArgs = [
			...selectors,
			"agent",
			"enroll",
			"--agent-harness",
			tool.executor,
		];
		say(`Setting up ${tool.name} for ${orgLabel} on this ${computer}…`);
		const approvalDeadline = Date.now() + 15 * 60_000;
		let enrolled = { ok: false, output: "" };
		for (;;) {
			if (cancelled.has(runKey)) throw new Error("Setup stopped.");
			if (runnerEnrollmentKey(tool) !== enrollment)
				throw new Error(
					"To finish setup, switch back to the Tedix account and organization you started with.",
				);
			enrolled = await tedix(enrollArgs, {
				env: probeEnv,
				onStart: (stop) => {
					stops[runKey] = () => {
						stop();
						stopWaiting();
					};
				},
				timeoutMs: 60_000,
			});
			stops[runKey] = stopWaiting;
			if (cancelled.has(runKey)) throw new Error("Setup stopped.");
			if (enrolled.ok) break;
			if (!/waiting for owner approval/i.test(enrolled.output)) {
				// A decided request needs an explicit retry. A connection failure
				// can be retried on reopening without losing an existing request.
				if (
					/Owner approval [0-9a-f-]+ for .+ identity is /i.test(enrolled.output)
				) {
					setRunnerEnrollmentPending(enrollment, false);
					delete steps[runKey]!.approval;
					delete steps[runKey]!.address;
				}
				break;
			}
			const approvalUrl = /Decide at (https:\/\/\S+)/i
				.exec(enrolled.output)?.[1]
				?.replace(/\.$/, "");
			const firstLook = steps[runKey]!.address !== approvalUrl;
			steps[runKey]!.approval = true;
			if (approvalUrl) steps[runKey]!.address = approvalUrl;
			say(
				`Waiting for an owner of ${orgLabel} to approve ${tool.name} on this ${computer}…`,
			);
			// The same approval opens once; "View request" shows it again.
			if (approvalUrl && firstLook)
				await openBrowser?.(approvalUrl).catch(() => {});
			if (Date.now() >= approvalDeadline)
				throw new Error(
					`An owner of ${orgLabel} needs to approve ${tool.name} on this ${computer}. Choose View request to check the status.`,
				);
			await new Promise((resolve) => setTimeout(resolve, 5000));
		}
		if (runnerEnrollmentKey(tool) !== enrollment)
			throw new Error(
				"To finish setup, switch back to the Tedix account and organization you started with.",
			);
		await must(Promise.resolve(enrolled));
		delete steps[runKey]!.approval;
		delete steps[runKey]!.address;
		delete stops[runKey];
		say(`Starting ${tool.name} for ${orgLabel} on this ${computer}…`);
		const sameOrg = readRunners().filter(
			(runner) => runner.organization === profile.org,
		);
		const earlier =
			sameOrg.find((runner) => runner.executor === tool.executor) ?? sameOrg[0];
		// A project folder is only for code. Without one the runner starts
		// from an empty folder of its own and gives each task an empty folder.
		const empty = join(configDir(), "no-project");
		const chosen =
			projectFolder() ?? (earlier?.repo === empty ? "" : earlier?.repo);
		const repo = chosen || empty;
		if (chosen) {
			if (!isCodeProject(repo))
				throw new Error(
					"Code tasks need a project folder that holds code managed with Git, and the folder in Settings does not. Under Project folder, choose Use without a folder or another folder, then try again.",
				);
		} else {
			mkdirSync(repo, { recursive: true });
			const initialized = isCodeProject(repo);
			if (!initialized)
				await must(run("git", ["init", "-q", repo], { timeoutMs: 15_000 }));
			// A failed first commit leaves the Git folder behind for the next try.
			if (
				!initialized ||
				!(
					await run("git", ["-C", repo, "rev-parse", "--verify", "HEAD"], {
						timeoutMs: 15_000,
					})
				).ok
			) {
				await must(
					run(
						"git",
						[
							"-C",
							repo,
							"-c",
							"user.name=Tedix",
							"-c",
							"user.email=local@tedix.local",
							"commit",
							"--allow-empty",
							"-q",
							"-m",
							"Initialize workspace",
						],
						{ timeoutMs: 15_000 },
					),
				);
			}
		}
		await must(
			tedix(
				[
					"lane",
					"serve",
					"--executor",
					tool.executor,
					"--coordinated",
					"--install",
					...selectors,
					"--repo",
					repo,
					...(earlier?.rules ? ["--rules", earlier.rules] : []),
				],
				{ env: probeEnv, onLine: say, timeoutMs: 60_000 },
			),
		);
		// A running supervisor reads the new entry by itself and starts only
		// this tool's runner; the other tools keep their tasks.
		await startRunnersIfStopped();
		setRunnerEnrollmentPending(enrollment, false);
		return `Checking that ${tool.name} can receive work from ${orgLabel}.`;
	});
}
