import { NativeContainerSandbox } from "@tedix/container-runtime/sandbox";
import { WorkerEntrypoint } from "cloudflare:workers";
import { outboundEgressHandler } from "./egress";
import { WORKSTATION_RUNTIME_EVENT_SHAPE_VERSION } from "./event-shape";
import {
	durableObjectNamespace,
	durableObjectNewUniqueId,
} from "@tedix/worker-kit/durable-objects";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { workstationHealth } from "./health";
import {
	inspectRepositoryNative,
	type RepositoryInspectionRequest,
} from "./repository-inspection";
import {
	NATIVE_SNAPSHOT_MAX_AGE_MS,
	snapshotFenceFromOutboundParams,
	snapshotMatches,
	snapshotMismatchReason,
	type WorkstationResumeSnapshot,
	type WorkstationSnapshotFence,
} from "./snapshot-resume";
import {
	emitSnapshotMetric,
	type SnapshotReason,
} from "./snapshot-observability";
import { EXPORT_WORKSPACE, IMPORT_WORKSPACE } from "./snapshot-migration";

const RESUME_SNAPSHOT_KEY = "native-resume-snapshot";
const CONTAINER_STARTED_KEY = "container-started";
const SNAPSHOT_ALARM_DELAY_MS = 9 * 60 * 1000;
// A raw Container, unlike the Sandbox class, does not trust the ephemeral CA
// that HTTPS interception mounts after start, and native exec processes do not
// inherit an entrypoint's environment. Install the CA into the system bundle on
// every configure (a restored snapshot carries the previous container's CA) so
// Git, curl, Python and Node/Bun (via NODE_EXTRA_CA_CERTS in the image) verify.
const TRUST_INTERCEPTION_CA = `
ca=/etc/cloudflare/certs/cloudflare-containers-ca.crt
i=0
while [ ! -s "$ca" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
[ -s "$ca" ] || { echo "CA did not arrive at $ca" >&2; exit 1; }
cp "$ca" /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
update-ca-certificates --fresh >/dev/null
`;

export interface TediRuntimeEnv {
	TediWorkstationRuntimeSandbox: DurableObjectNamespace<TediWorkstationRuntimeSandbox>;
	API_SERVICE?: Fetcher;
	CF_ACCOUNT_ID?: string;
	CLOUDFLARE_API_TOKEN?: string;
	CLOUDFLARE_ZONE_ID?: string;
	ENVIRONMENT?: string;
	GIT_SHA?: string;
	RUNTIME_ANALYTICS?: AnalyticsEngineDataset;
	WORKSTATION_EGRESS_PROXY?: Fetcher;
}
interface LaunchRequest {
	executionId: string;
	argv: readonly [string, ...string[]];
	cwd?: string;
	env?: Record<string, string>;
	timeout?: number;
	metadata?: {
		command: string;
		cwd: string;
		context: Record<string, unknown>;
		timeoutMs: number | null;
	};
}
type Association = { metadata?: LaunchRequest["metadata"] } & (
	| { fingerprint: string; state: "dispatching" }
	| { fingerprint: string; state: "started"; nativeId: string }
	| {
			fingerprint: string;
			state: "terminal";
			nativeId: string;
			exitCode: number | null;
			startedAt?: string;
			endedAt?: string;
			timedOut?: boolean;
			signal?: number;
			error?: string;
	  }
);

interface WorkstationOutboundProps {
	className: string;
	containerId: string;
	params?: unknown;
}

interface TediWorkstationState extends DurableObjectState {
	readonly exports: Cloudflare.Exports & {
		readonly WorkstationOutbound: (options: {
			props: WorkstationOutboundProps;
		}) => Fetcher;
	};
}

export class WorkstationOutbound extends WorkerEntrypoint<
	TediRuntimeEnv,
	WorkstationOutboundProps
> {
	override fetch(request: Request): Promise<Response> {
		return outboundEgressHandler(request, this.env, this.ctx.props);
	}
}

export class TediWorkstationRuntimeSandbox extends NativeContainerSandbox<TediRuntimeEnv> {
	readonly #exports: TediWorkstationState["exports"];
	#outboundParams: unknown;
	#snapshotFence: WorkstationSnapshotFence | null | undefined;
	#containerAccesses = 0;
	#idleSnapshot?: Promise<void>;
	#access: Promise<void> | undefined;
	#checkedMigration = false;

	constructor(ctx: TediWorkstationState, env: TediRuntimeEnv) {
		super(ctx, env);
		this.#exports = ctx.exports;
	}

	protected get containerTelemetrySurface(): string {
		return "workstation";
	}

	protected startOptions(): ContainerStartupOptions {
		return {
			image: this.container.images.workstation,
			instance: "standard-2",
			enableInternet: false,
			labels: {
				platform: "tedix",
				env: this.env.ENVIRONMENT ?? "production",
				workstation: this.ctx.id.name ?? this.ctx.id.toString(),
			},
		};
	}

	async #currentSnapshotFence(): Promise<WorkstationSnapshotFence | null> {
		if (this.#snapshotFence !== undefined) return this.#snapshotFence;
		this.#outboundParams ??= await this.ctx.storage.get("outbound-params");
		this.#snapshotFence = snapshotFenceFromOutboundParams(this.#outboundParams);
		return this.#snapshotFence;
	}

	protected override async ensureContainer(): Promise<void> {
		if (this.#access) return this.#access;
		this.#access = this.#ensureReady();
		try {
			await this.#access;
		} catch (error) {
			this.#checkedMigration = false;
			throw error;
		} finally {
			this.#access = undefined;
		}
	}

	async #ensureReady(): Promise<void> {
		if (!this.#checkedMigration && this.container.running) {
			const saved =
				await this.ctx.storage.get<WorkstationResumeSnapshot>(
					RESUME_SNAPSHOT_KEY,
				);
			// A previous isolate may have stopped halfway through extraction.
			if (saved?.migrationStarted)
				await this.container.destroy("interrupted workstation image migration");
		}
		this.#checkedMigration = true;
		await super.ensureContainer();
	}

	async #migrateSnapshot(
		saved: WorkstationResumeSnapshot,
		options: ContainerStartupOptions,
	): Promise<void> {
		const binding = this.env.TediWorkstationRuntimeSandbox;
		const source = durableObjectNamespace(binding, this.env).get(
			durableObjectNewUniqueId(binding, this.env),
		);
		await this.ctx.storage.put(RESUME_SNAPSHOT_KEY, {
			...saved,
			migrationStarted: true,
		} satisfies WorkstationResumeSnapshot);
		try {
			this.container.start(options);
			const imported = await this.container.exec(
				["/bin/sh", "-c", IMPORT_WORKSPACE],
				{ stdin: "pipe", stdout: "ignore", stderr: "ignore" },
			);
			if (!imported.stdin)
				throw new Error("Workstation image migration input is unavailable");
			await Promise.all([
				source.exportResumeArchive(saved.snapshot.id, imported.stdin),
				imported.exitCode.then((code) => {
					if (code !== 0)
						throw new Error(
							"Workstation image migration could not import its archive",
						);
				}),
			]);
			const fence = await this.#currentSnapshotFence();
			if (!fence || !snapshotMatches(saved, { fence, image: saved.image }))
				throw new Error("Workstation lease changed during image migration");
			await this.ctx.storage.delete(RESUME_SNAPSHOT_KEY);
		} catch (error) {
			if (this.container.running)
				await this.container.destroy("workstation image migration failed");
			throw error;
		} finally {
			this.ctx.waitUntil(source.destroy().catch(() => undefined));
		}
	}

	// Internal RPC on a fresh helper DO, whose ID never leaves this Worker.
	async exportResumeArchive(
		snapshotId: string,
		target: WritableStream,
	): Promise<void> {
		if (this.container.running || this.ctx.id.name)
			throw new Error("Workstation archive requires a disposable container");
		this.container.start({
			containerSnapshot: { id: snapshotId },
			instance: "standard-1",
			enableInternet: false,
		});
		await this.container.setInactivityTimeout(this.inactivityTimeoutMs);
		const exported = await this.container.exec(
			["/bin/sh", "-c", EXPORT_WORKSPACE],
			{ stderr: "ignore" },
		);
		if (!exported.stdout)
			throw new Error("Workstation image migration archive is unavailable");
		await exported.stdout.pipeTo(target);
		if ((await exported.exitCode) !== 0)
			throw new Error(
				"Workstation image migration could not export its archive",
			);
	}

	// One final "resume" metric per actual resume: a start of a workstation that
	// ran before (a started marker) or that holds a saved snapshot. A first boot
	// is not a resume and emits none.
	protected override async startContainer(): Promise<void> {
		const startedAt = Date.now();
		const saved =
			await this.ctx.storage.get<WorkstationResumeSnapshot>(
				RESUME_SNAPSHOT_KEY,
			);
		const resuming =
			Boolean(saved) ||
			(await this.ctx.storage.get(CONTAINER_STARTED_KEY)) === true;
		let result: { disk: "preserved" | "new"; reason: SnapshotReason };
		try {
			result = await this.#startContainer();
		} catch (error) {
			if (resuming)
				emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
					operation: "resume",
					outcome: "failure",
					reason: "start_failed",
					durationMs: Date.now() - startedAt,
					retainedReference: 0,
				});
			throw error;
		}
		await this.ctx.storage.put(CONTAINER_STARTED_KEY, true);
		if (resuming)
			emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
				operation: "resume",
				outcome: "success",
				reason: result.disk === "preserved" ? "disk_preserved" : result.reason,
				durationMs: Date.now() - startedAt,
				retainedReference: 0,
			});
	}

	async #startContainer(): Promise<{
		disk: "preserved" | "new";
		reason: SnapshotReason;
	}> {
		const options = this.startOptions();
		const image = options.image;
		if (!image) throw new Error("Workstation container image is unavailable");
		const fence = await this.#currentSnapshotFence();
		const saved =
			await this.ctx.storage.get<WorkstationResumeSnapshot>(
				RESUME_SNAPSHOT_KEY,
			);
		const createdAtMs = saved ? Date.parse(saved.createdAt) : Number.NaN;
		const ageMs = Number.isFinite(createdAtMs)
			? Math.max(0, Date.now() - createdAtMs)
			: 0;
		const mismatch = saved
			? snapshotMismatchReason(saved, { fence, image })
			: null;
		let fallbackReason: typeof mismatch | "provider_rejected" = null;
		if (saved && mismatch === "image_mismatch") {
			const startedAt = Date.now();
			try {
				await this.#migrateSnapshot(saved, options);
				emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
					operation: "migrate",
					outcome: "success",
					reason: "image_mismatch",
					durationMs: Date.now() - startedAt,
					ageMs,
					retainedReference: 0,
				});
				return { disk: "preserved", reason: "none" };
			} catch (error) {
				emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
					operation: "migrate",
					outcome: "failure",
					reason: "image_mismatch",
					durationMs: Date.now() - startedAt,
					ageMs,
					retainedReference: 1,
				});
				throw error;
			}
		}
		if (saved && mismatch === null) {
			const startedAt = Date.now();
			try {
				const { image: _image, ...restoreOptions } = options;
				this.container.start({
					...restoreOptions,
					containerSnapshot: { id: saved.snapshot.id },
				});
				if (!(await this.container.inspect()))
					throw new Error("Snapshot restore did not start a container");
				await this.ctx.storage.delete(RESUME_SNAPSHOT_KEY);
				emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
					operation: "restore",
					outcome: "success",
					reason: "none",
					durationMs: Date.now() - startedAt,
					ageMs,
					retainedReference: 0,
				});
				return { disk: "preserved", reason: "none" };
			} catch {
				fallbackReason = "provider_rejected";
				if (this.container.running)
					await this.container.destroy("native snapshot restore rejected");
				await this.ctx.storage.delete(RESUME_SNAPSHOT_KEY);
				emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
					operation: "restore",
					outcome: "failure",
					reason: "provider_rejected",
					durationMs: Date.now() - startedAt,
					ageMs,
					retainedReference: 0,
				});
			}
		} else if (saved) {
			fallbackReason = mismatch ?? "fence_mismatch";
			await this.ctx.storage.delete(RESUME_SNAPSHOT_KEY);
			emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
				operation: "discard",
				outcome: "success",
				reason: fallbackReason,
				ageMs,
				retainedReference: 0,
			});
		}
		const fallbackStartedAt = Date.now();
		try {
			await super.startContainer();
		} catch (error) {
			if (fallbackReason)
				emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
					operation: "fallback",
					outcome: "failure",
					reason: fallbackReason,
					durationMs: Date.now() - fallbackStartedAt,
					ageMs,
					retainedReference: 0,
				});
			throw error;
		}
		if (fallbackReason)
			emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
				operation: "fallback",
				outcome: "success",
				reason: fallbackReason,
				durationMs: Date.now() - fallbackStartedAt,
				ageMs,
				retainedReference: 0,
			});
		return { disk: "new", reason: fallbackReason ?? "no_snapshot" };
	}

	protected override async afterContainerAccess(): Promise<void> {
		await this.ctx.storage.setAlarm(Date.now() + SNAPSHOT_ALARM_DELAY_MS);
	}

	protected override async withContainerAccess<T>(
		operation: () => Promise<T>,
	): Promise<T> {
		while (this.#idleSnapshot) await this.#idleSnapshot;
		this.#containerAccesses++;
		try {
			return await operation();
		} finally {
			this.#containerAccesses--;
		}
	}

	async alarm(): Promise<void> {
		if (this.#idleSnapshot) return;
		if (this.#containerAccesses > 0) {
			await this.afterContainerAccess();
			return;
		}

		// Claim the idle transition before the first await. Accesses that arrive
		// during it must wait through both snapshot creation and destruction.
		const transition = Promise.withResolvers<void>();
		this.#idleSnapshot = transition.promise;
		try {
			const alarm = await this.ctx.storage.getAlarm();
			if (alarm !== null && alarm > Date.now()) return;
			if (this.container.running && (await this.hasActiveProcesses())) {
				await this.afterContainerAccess();
				return;
			}
			const result = await this.#saveResumeSnapshot();
			if (result.status === "saved" && this.container.running) {
				try {
					await this.container.destroy("native snapshot saved for idle resume");
				} catch (error) {
					if (this.container.running)
						await this.ctx.storage.delete(RESUME_SNAPSHOT_KEY);
					throw error;
				}
			}
		} finally {
			this.#idleSnapshot = undefined;
			transition.resolve();
		}
	}

	protected override async configureContainer(): Promise<void> {
		this.#outboundParams ??= await this.ctx.storage.get("outbound-params");
		const outbound = this.#exports.WorkstationOutbound({
			props: {
				className: "TediWorkstationRuntimeSandbox",
				containerId: this.ctx.id.toString(),
				params: this.#outboundParams,
			},
		});
		await this.container.interceptAllOutboundHttp(outbound);
		await this.container.interceptOutboundHttps("*", outbound);
		const trust = await (
			await this.container.exec(["/bin/sh", "-c", TRUST_INTERCEPTION_CA])
		).output();
		if (trust.exitCode !== 0)
			throw new Error(
				`Workstation could not trust the HTTPS interception CA: ${new TextDecoder().decode(trust.stderr).trim()}`,
			);
	}

	async setOutboundPolicy(params: unknown): Promise<void> {
		await this.withContainerAccess(async () => {
			this.#outboundParams = params;
			this.#snapshotFence = snapshotFenceFromOutboundParams(params);
			await this.ctx.storage.put("outbound-params", params);
			if (this.container.running) {
				await this.configureContainer();
				await this.afterContainerAccess();
			}
		});
	}

	async snapshotForResume() {
		return this.withContainerAccess(() => this.#saveResumeSnapshot());
	}

	async #saveResumeSnapshot(): Promise<
		| { status: "saved"; snapshotId: string; expiresAt: string }
		| { status: "not_running" | "missing_fence" }
	> {
		// Never snapshot a container that is still importing its workspace.
		await this.#access?.catch(() => undefined);
		if (!this.container.running) {
			emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
				operation: "create",
				outcome: "skipped",
				reason: "not_running",
				retainedReference: 0,
			});
			return { status: "not_running" };
		}
		const fence = await this.#currentSnapshotFence();
		if (!fence) {
			emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
				operation: "create",
				outcome: "skipped",
				reason: "missing_fence",
				retainedReference: 0,
			});
			return { status: "missing_fence" };
		}
		const image = this.container.images.workstation;
		if (!image) throw new Error("Workstation container image is unavailable");
		const existing =
			await this.ctx.storage.get<WorkstationResumeSnapshot>(
				RESUME_SNAPSHOT_KEY,
			);
		if (existing && snapshotMatches(existing, { fence, image }))
			return {
				status: "saved",
				snapshotId: existing.snapshot.id,
				expiresAt: existing.expiresAt,
			};
		const startedAt = Date.now();
		const sync = await (await this.container.exec(["sync"])).output();
		if (sync.exitCode !== 0) {
			emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
				operation: "create",
				outcome: "failure",
				reason: "sync_failed",
				durationMs: Date.now() - startedAt,
				retainedReference: 0,
			});
			throw new Error("Container filesystem sync failed before snapshot");
		}
		const createdAt = new Date();
		let snapshot: ContainerSnapshot;
		try {
			snapshot = await this.container.snapshotContainer({
				name: `tedix-${fence.workstationId.slice(0, 32)}-${createdAt.getTime()}`,
			});
		} catch (error) {
			emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
				operation: "create",
				outcome: "failure",
				reason: "provider_rejected",
				durationMs: Date.now() - startedAt,
				retainedReference: 0,
			});
			throw error;
		}
		const expiresAt = new Date(
			createdAt.getTime() + NATIVE_SNAPSHOT_MAX_AGE_MS,
		).toISOString();
		await this.ctx.storage.put(RESUME_SNAPSHOT_KEY, {
			createdAt: createdAt.toISOString(),
			expiresAt,
			fence,
			image,
			snapshot,
		} satisfies WorkstationResumeSnapshot);
		emitSnapshotMetric(this.env.RUNTIME_ANALYTICS, {
			operation: "create",
			outcome: "success",
			reason: "none",
			durationMs: Date.now() - startedAt,
			retainedReference: 1,
		});
		return { status: "saved", snapshotId: snapshot.id, expiresAt };
	}

	async inspectRepository(request: RepositoryInspectionRequest) {
		return inspectRepositoryNative(async (argv, options) => {
			const started = await this.exec(argv, options);
			const process = await this.getProcess(started.id);
			if (!process)
				throw new Error("Repository inspection process disappeared");
			return process;
		}, request);
	}

	async launchExecution(request: LaunchRequest) {
		if (!request.executionId) throw new Error("Execution identity is required");
		const canonical = JSON.stringify([
			request.argv,
			request.cwd ?? null,
			Object.entries(request.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
			request.timeout ?? null,
			request.metadata ?? null,
		]);
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(canonical),
		);
		const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
		const key = `execution:${request.executionId}`;
		const claimed = await this.ctx.storage.transaction(async (storage) => {
			const existing = await storage.get<Association>(key);
			if (existing) {
				if (existing.fingerprint !== fingerprint)
					throw new Error(
						"Execution identity was reused with different launch arguments",
					);
				return false;
			}
			await storage.put(key, {
				state: "dispatching",
				fingerprint,
				metadata: request.metadata,
			} satisfies Association);
			return true;
		});
		if (!claimed)
			return (await this.readExecutionAssociation(request.executionId))!;
		// No native launch occurs within the storage transaction. A lost response
		// leaves the durable dispatching record and can never trigger a repeat.
		try {
			const process = await this.startProcess(
				request.executionId,
				request.argv,
				{
					cwd: request.cwd,
					env: request.env,
					timeout: request.timeout,
				},
			);
			await this.ctx.storage.put(key, {
				state: "started",
				fingerprint,
				nativeId: process.id,
				metadata: request.metadata,
			} satisfies Association);
			return {
				state: "started" as const,
				executionId: request.executionId,
				nativeId: process.id,
				metadata: request.metadata,
			};
		} catch (error) {
			console.error({
				component: "tedi.workstation.runtime",
				event: "native_launch_unconfirmed",
				message:
					"workstation native launch outcome could not be durably confirmed",
				exception: exceptionTopology(error),
			});
			return {
				state: "unknown" as const,
				executionId: request.executionId,
				observation: "unavailable" as const,
				metadata: request.metadata,
			};
		}
	}

	async readExecutionAssociation(executionId: string) {
		let record = await this.ctx.storage.get<Association>(
			`execution:${executionId}`,
		);
		if (!record) return null;
		if (record.state === "started") {
			const startedRecord = record;
			try {
				const process = await this.getProcess(startedRecord.nativeId);
				const status = process ? await process.status() : null;
				if (status && (status.state === "exited" || status.state === "error")) {
					const terminal: Association = {
						...startedRecord,
						state: "terminal",
						exitCode: status.state === "exited" ? status.exit.code : null,
						startedAt: status.startedAt,
						endedAt: status.endedAt,
						...(status.state === "exited"
							? {
									timedOut: status.exit.timedOut,
									signal: status.exit.signal,
								}
							: { error: status.error.message }),
					};
					record = await this.ctx.storage.transaction(async (storage) => {
						const current = await storage.get<Association>(
							`execution:${executionId}`,
						);
						if (
							current?.state === "started" &&
							current.fingerprint === startedRecord.fingerprint &&
							current.nativeId === startedRecord.nativeId
						) {
							await storage.put(`execution:${executionId}`, terminal);
							return terminal;
						}
						return current ?? startedRecord;
					});
				}
			} catch {
				// Native observation is not authority to mutate or replay the launch.
			}
		}
		if (record.state === "terminal") {
			return {
				state: "terminal" as const,
				executionId,
				nativeId: record.nativeId,
				exitCode: record.exitCode,
				startedAt: record.startedAt,
				endedAt: record.endedAt,
				timedOut: record.timedOut,
				signal: record.signal,
				error: record.error,
				metadata: record.metadata,
			};
		}
		return record.state === "started"
			? {
					state: "started" as const,
					executionId,
					nativeId: record.nativeId,
					metadata: record.metadata,
				}
			: {
					state: "unknown" as const,
					executionId,
					observation: "unavailable" as const,
					metadata: record.metadata,
				};
	}

	getWorkstationIdentity() {
		return this.ctx.id.toString();
	}
}

export default {
	fetch(request: Request, env: TediRuntimeEnv): Response {
		const url = new URL(request.url);
		// authz: public — liveness + deployed-sha probe; serves no tenant data.
		if (url.pathname === "/health") {
			return Response.json(
				workstationHealth(env, WORKSTATION_RUNTIME_EVENT_SHAPE_VERSION),
			);
		}

		return Response.json({
			eventShapeVersion: WORKSTATION_RUNTIME_EVENT_SHAPE_VERSION,
			status: "ok",
			service: "tedi-workstation-runtime",
		});
	},
};
