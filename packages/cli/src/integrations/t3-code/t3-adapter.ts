import { managedTurnSamples } from "../../managed-request-samples";
import { t3OptionsSchema } from "@tedix/api-contract/schemas/runner-routing";
import type {
	AgentSession,
	AgentSessionSnapshot,
	AgentOpenSession,
} from "../../agent-adapter";
import { agentFailure } from "../../agent-failure";
import { AgentEvents } from "../../agent-runtime";
import type { T3Adapter } from "../../t3";
import { stopRetainedT3Turn } from "./t3-retained-turn";
import { T3Unavailable } from "./t3-connection-types";
import { t3Silence } from "./t3-silence";
import {
	endpointCache,
	minimumT3Version,
	t3Endpoint,
	t3Rpc,
} from "./t3-endpoint";
import { t3Headroom, t3Idle, t3Liveness, t3Quota } from "./t3-quota";
import {
	extractT3RunTelemetry,
	recoverT3Run,
	t3AwaitsBackground,
	t3LaterRun,
	watchT3Turn,
} from "./t3-run-result";
import { configSchema, type T3Config, type T3ThreadState } from "./t3-schemas";
import {
	archiveT3Thread,
	deleteT3Thread,
	createT3LaneThread,
	interruptT3Turn,
	listT3Threads,
	normalizeT3ThreadId,
	readT3Thread,
	sendT3Turn,
	showT3Thread,
} from "./t3-threads";
import {
	removeT3,
	setupT3,
	t3SettingsFile,
	t3Status,
	T3_PRODUCT_NAME,
} from "./host-setup";

export async function probeT3() {
	const endpoint = await t3Endpoint();
	const config = await t3Rpc(endpoint, "server.getConfig", {});
	return configSchema.parse(config);
}

/** The CLI version and signed-in account T3 reads from the agent on this machine. */
export function t3AgentIdentity(provider: T3Config["providers"][number]) {
	const version = provider.version?.trim() || undefined;
	const account =
		provider.auth?.email?.trim() || provider.auth?.label?.trim() || undefined;
	const unsupported =
		provider.compatibilityAdvisory?.status === "unsupported" ||
		provider.compatibilityAdvisory?.status === "broken";
	const updateAvailable = provider.versionAdvisory?.status === "behind_latest";
	const versionIssue = unsupported
		? ("unsupported" as const)
		: updateAvailable
			? ("update-available" as const)
			: undefined;
	const recommended = unsupported
		? provider.compatibilityAdvisory?.recommendedVersion
		: provider.versionAdvisory?.latestVersion;
	return {
		...(version ? { version } : {}),
		...(account ? { account } : {}),
		...(versionIssue ? { versionIssue } : {}),
		...(versionIssue && recommended ? { recommendedVersion: recommended } : {}),
	};
}

const adapter: T3Adapter = {
	capabilities: () => ({
		resume: "native",
		interrupt: true,
		steering: false,
		longLivedProcess: true,
		pushesStatus: false,
		reportsTurnLiveness: true,
		terminalStatusQuality: "strong",
		approvals: true,
	}),
	openSession: openT3Session,
	stopRetainedTurn: stopRetainedT3Turn,
	async readRetainedUsage(threadId, turns, managed) {
		const state = await showT3Thread(threadId, 40);
		// A thread that never had a run used nothing: an empty, known count.
		if (!state.thread.latestRunId && !state.thread.activeRunId) return [];
		if (!turns.length) return;
		const runIds = new Set<string>();
		for (const { marker, runId } of turns) {
			const matching = state.messages.filter(
				(row) => row.role === "user" && row.text.endsWith(marker),
			);
			const id = runId ?? (matching.length === 1 ? matching[0]?.runId : null);
			if (!id) return;
			runIds.add(id);
		}
		if (state.thread.activeRunId && runIds.has(state.thread.activeRunId))
			return;
		const samples = [...runIds].flatMap((id) => {
			const result = extractT3RunTelemetry(state, id);
			if (runIds.size !== 1) return result.usageSamples ?? [];
			return managedTurnSamples(managed.workItemId, managed.cwd, result) ?? [];
		});
		return samples.length ? samples : undefined;
	},
	async probe() {
		let config: T3Config;
		try {
			config = await probeT3();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return {
				installed: false,
				signedIn: null,
				models: null,
				quota: null,
				environmentId: "unknown",
				capabilities: [],
				providers: [],
			};
		}
		const { environment, providers } = config;
		const models = providers.flatMap((provider) =>
			(provider.models ?? []).map(
				(model) => `${provider.instanceId}/${model.slug}`,
			),
		);
		const quota = providers.flatMap((provider) =>
			(provider.models ?? []).flatMap((model) => {
				const remainingPercent = t3Headroom(
					provider,
					model.slug,
					Date.now(),
					60_000,
				);
				return remainingPercent === undefined
					? []
					: [
							{
								model: `${provider.instanceId}/${model.slug}`,
								remainingPercent,
							},
						];
			}),
		);
		return {
			installed: true,
			signedIn: providers.some(
				(provider) => provider.auth?.status === "authenticated",
			)
				? true
				: providers.every(
							(provider) => provider.auth?.status === "unauthenticated",
					  )
					? false
					: null,
			models: providers.some((provider) => provider.models !== undefined)
				? models
				: null,
			quota: quota.length ? quota : null,
			environmentId: environment.environmentId,
			capabilities: environment.capabilities.serverBrowser
				? ["browser-use"]
				: [],
			providers: providers.map((provider) => ({
				id: provider.instanceId,
				driver: provider.driver,
				...(provider.displayName ? { name: provider.displayName } : {}),
				...t3AgentIdentity(provider),
				available:
					provider.enabled &&
					provider.installed &&
					provider.status === "ready" &&
					provider.auth?.status !== "unauthenticated",
				status:
					provider.auth?.status === "unauthenticated"
						? "unauthenticated"
						: !provider.enabled
							? "disabled"
							: !provider.installed
								? "not_installed"
								: provider.status,
				...(provider.models
					? {
							models: provider.models.slice(0, 100).map((model) => ({
								id: model.slug,
								...(model.name ? { label: model.name } : {}),
							})),
						}
					: {}),
				headroom: (model, now, maxAgeMs) =>
					t3Headroom(provider, model, now, maxAgeMs),
				quota: (model) => t3Quota(provider, model),
				planQuota: () => t3Quota(provider),
				async refreshQuota(model) {
					const endpoint = await t3Endpoint();
					await t3Rpc(endpoint, "server.refreshProviders", {
						instanceId: provider.instanceId,
						limitsOnly: true,
					});
					const refreshed = (await probeT3()).providers.find(
						(row) => row.instanceId === provider.instanceId,
					);
					return refreshed && t3Quota(refreshed, model);
				},
			})),
		};
	},
	async attachSession(sessionId) {
		const threadId = normalizeT3ThreadId(sessionId);
		const { thread } = await readT3Thread(threadId, 0);
		return t3Session(thread, {
			version: 1,
			sessionId: threadId,
			cwd: thread.worktreePath ?? process.cwd(),
			model: `${thread.providerInstanceId}/${thread.model}`,
			settings: {},
		});
	},
	listThreads: listT3Threads,
	archiveThread: archiveT3Thread,
	deleteThread: deleteT3Thread,
	productName: T3_PRODUCT_NAME,
	settingsPath: t3SettingsFile,
	setup: setupT3,
	remove: removeT3,
	setupStatus: t3Status,
	async verifySetup() {
		const status = t3Status();
		if (!status.installed || status.enabled === false)
			throw new Error(
				"Add Tedix to T3 Code first, then check the connection again.",
			);
		const probed = await probeT3();
		const readyProviders = probed.providers.filter(
			(provider) =>
				provider.enabled &&
				provider.installed &&
				provider.status === "ready" &&
				provider.auth?.status !== "unauthenticated",
		);
		if (!readyProviders.length)
			throw new Error(
				"Open T3 Code and finish setting up at least one agent on its Welcome or Providers screen, then check again.",
			);
	},
};

export default adapter;

async function openT3Session(options: AgentOpenSession): Promise<AgentSession> {
	const settings = t3OptionsSchema.parse(options.settings);
	const thread = await createT3LaneThread(
		options.cwd,
		options.model,
		settings,
		options.title ?? "Agent session",
		options.resume?.sessionId,
		options.setupId,
	);
	return t3Session(thread, {
		version: 1,
		sessionId: thread.threadId,
		cwd: options.cwd,
		model: options.model,
		settings,
		...(options.resume?.pending && { pending: { ...options.resume.pending } }),
	});
}

function t3Session(
	thread: T3ThreadState["thread"],
	snapshot: AgentSessionSnapshot,
): AgentSession {
	const events = new AgentEvents();
	const controller = new AbortController();
	let busy = false;
	let watching: string | undefined;
	let watchDone: Promise<void> | undefined;
	let requestPending = false;
	let liveness: ReturnType<typeof t3Liveness> | undefined;
	const seen = new Set<string>();
	let silence: ReturnType<typeof t3Silence.watch> | undefined;
	let outage = false;
	events.push({ type: "session_status", status: "ready" });
	const observe = (turnId: string, marker: string) => {
		if (watching === turnId) return;
		watching = turnId;
		liveness = undefined;
		requestPending = false;
		busy = true;
		events.push({ type: "turn_started", turnId, marker });
		silence?.close();
		const watched = (silence = t3Silence.watch());
		outage = false;
		let terminal: T3ThreadState["thread"]["status"] | undefined;
		watchDone = watchT3Turn(
			snapshot.sessionId,
			turnId,
			(state) => {
				if (
					state.thread.providerInstanceId !== thread.providerInstanceId ||
					state.thread.model !== thread.model
				)
					throw new Error("T3 thread model changed during this Attempt");
				// A later run's status says nothing about how this turn ended.
				terminal = t3LaterRun(state.thread, turnId)
					? undefined
					: state.thread.status;
				liveness = t3Liveness(state, turnId);
				watched.read(liveness.progress);
				events.push({
					type: "turn_snapshot",
					turnId,
					telemetry: extractT3RunTelemetry(state, turnId),
					liveness,
				});
				// A request from a later run is not this turn's to answer.
				const pending =
					state.thread.pendingRequestCount > 0 &&
					!t3LaterRun(state.thread, turnId);
				events.push({
					type: "session_status",
					status: pending ? "waiting" : "running",
				});
				if (pending !== requestPending) {
					requestPending = pending;
					events.push({
						type: "request",
						turnId,
						id: `${turnId}:provider`,
						status: pending ? "pending" : "resolved",
					});
				}
				for (const message of state.messages) {
					if (message.runId !== turnId || message.role === "user") continue;
					const key = JSON.stringify(message);
					if (seen.has(key)) continue;
					seen.add(key);
					if (seen.size > 256) seen.delete(seen.values().next().value!);
					events.push({
						type: "message",
						turnId,
						role: message.role,
						text: message.text,
					});
				}
			},
			controller.signal,
		)
			.finally(() => watched.close())
			.then((result) => {
				if (controller.signal.aborted) return;
				if (result.exit === 0) {
					events.push({
						type: "message",
						turnId,
						role: "assistant",
						text: result.message,
						phase: "final",
					});
					events.push({ type: "turn_terminal", turnId, status: "completed" });
				} else if (
					!result.failure &&
					(terminal === "interrupted" || terminal === "cancelled")
				)
					events.push({ type: "turn_terminal", turnId, status: "interrupted" });
				else
					events.push({
						type: "turn_terminal",
						turnId,
						status: "failed",
						failure:
							result.failure ?? agentFailure(new Error(result.message), "turn"),
					});
			})
			.catch((error) => {
				if (!controller.signal.aborted)
					events.push({
						type: "turn_observation_lost",
						turnId,
						message: String(error),
					});
			})
			.finally(() => {
				busy = false;
				if (!controller.signal.aborted)
					events.push({ type: "session_status", status: "ready" });
			});
	};
	const recover: AgentSession["recover"] = async (marker, knownTurnId) => {
		if (controller.signal.aborted) throw new Error("Agent session is closed");
		const receipt =
			snapshot.pending?.marker === marker ? snapshot.pending : { marker };
		let turnId: string | undefined;
		try {
			turnId = await recoverT3Run(snapshot.sessionId, {
				marker,
				runId: receipt.turnId ?? knownTurnId,
			});
		} catch (error) {
			if (error instanceof T3Unavailable) throw error;
			return "unknown";
		}
		if (!turnId) {
			// Nothing arrived, so the same marker may be sent again.
			delete snapshot.pending;
			return "absent";
		}
		snapshot.pending = { marker, turnId };
		observe(turnId, marker);
		return "delivered";
	};
	return {
		events,
		identity: {
			provider: thread.providerInstanceId,
			model: thread.model,
			version: endpointCache?.version ?? minimumT3Version,
			link: thread.link,
		},
		async isIdle() {
			return t3Idle((await readT3Thread(snapshot.sessionId, 0)).thread);
		},
		async canContinueTurn(expectedTurnId) {
			const current = (await readT3Thread(snapshot.sessionId, 0)).thread;
			return (
				current.status === "failed" &&
				t3Idle(current) &&
				current.latestRunId === expectedTurnId &&
				current.pendingRequestCount === 0 &&
				!current.pendingBackgroundTasks?.length
			);
		},
		async isTurnStopped() {
			try {
				const state = await showT3Thread(snapshot.sessionId, watching ? 40 : 0);
				const current = state.thread;
				if (!t3Idle(current)) return false;
				// Let the watcher deliver any recorded terminal result for this
				// turn. A run waiting on its background tasks has none yet.
				if (
					watching &&
					!t3AwaitsBackground(state, watching) &&
					((current.latestRunId === watching && current.status !== "idle") ||
						t3LaterRun(current, watching))
				)
					await watchDone;
				return true;
			} catch (error) {
				if (
					error instanceof Error &&
					!(error instanceof T3Unavailable) &&
					error.message.startsWith(
						`Thread ${snapshot.sessionId} is no longer available`,
					)
				)
					return true;
				throw error;
			}
		},
		async confirmStallSafe() {
			if (!watching || !liveness || liveness.busy) return false;
			const { progress } = liveness;
			const latest = t3Liveness(
				await showT3Thread(snapshot.sessionId),
				watching,
			);
			if (latest.busy || latest.progress !== progress) return false;
			const verdict = silence?.stall();
			outage = verdict === "outage";
			return verdict !== "wait";
		},
		stalledByOutage: () => outage,
		async startTurn({ text, marker }) {
			if (controller.signal.aborted) throw new Error("Agent session is closed");
			if (!marker.trim()) throw new Error("A turn needs a delivery marker");
			if (snapshot.pending?.marker === marker) {
				if ((await recover(marker)) !== "delivered")
					throw new Error("Agent delivery is unconfirmed");
				return;
			}
			if (busy)
				throw new Error("Agent does not support steering an active turn");
			busy = true;
			try {
				if (!t3Idle((await readT3Thread(snapshot.sessionId, 0)).thread))
					throw new Error("Agent does not support steering an active turn");
				snapshot.pending = { marker };
				const turnId = await sendT3Turn(
					snapshot.sessionId,
					`${text}\n\n${marker}`,
					marker,
				);
				snapshot.pending = { marker, turnId };
				observe(turnId, marker);
			} catch (error) {
				busy = false;
				throw error;
			}
		},
		async interrupt() {
			const turnId = snapshot.pending?.turnId;
			if (!turnId) throw new Error("No confirmed turn to interrupt");
			const { activeRunId } = (await readT3Thread(snapshot.sessionId, 0))
				.thread;
			if (activeRunId === turnId)
				await interruptT3Turn(snapshot.sessionId, turnId);
		},
		recover,
		snapshot: () => structuredClone(snapshot),
		async close() {
			controller.abort();
			await watchDone;
			events.push({ type: "session_status", status: "closed" });
			events.end();
		},
	};
}
