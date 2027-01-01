import { SandboxFileError } from "@cloudflare/sandbox";
import { NativeContainerSandbox } from "@tedix/container-runtime/sandbox";
import {
	durableObjectNamespace,
	durableObjectNewUniqueId,
} from "@tedix/worker-kit/durable-objects";
import type { WorkstationEgressContext } from "./egress-types";
import {
	launchExecution,
	readExecutionAssociation,
	type LaunchRequest,
} from "./execution-association";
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
import { configureOutboundInterception } from "./workstation-outbound";

const RESUME_SNAPSHOT_KEY = "native-resume-snapshot";
const CONTAINER_STARTED_KEY = "container-started";
const PUBLISHER_KEY = "publisher-computer";
const SNAPSHOT_ALARM_DELAY_MS = 9 * 60 * 1000;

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

interface TediWorkstationState extends DurableObjectState {
	readonly exports: Cloudflare.Exports & {
		readonly WorkstationOutbound: (options: {
			props: WorkstationEgressContext;
		}) => Fetcher;
	};
}

export class TediWorkstationRuntimeSandbox extends NativeContainerSandbox<TediRuntimeEnv> {
	readonly #exports: TediWorkstationState["exports"];
	#outboundParams: unknown;
	/** Policy this object last applied to the running container. */
	#appliedPolicy: string | undefined;
	/** Command defaults from the running container's image. */
	#commandEnvironment: Record<string, string> | undefined;
	#snapshotFence: WorkstationSnapshotFence | null | undefined;
	#containerAccesses = 0;
	#idleSnapshot?: Promise<void>;
	#access: Promise<void> | undefined;
	#checkedMigration = false;
	/** True on a disposable computer that checks one commit for publishing. */
	#publisher = false;

	constructor(ctx: TediWorkstationState, env: TediRuntimeEnv) {
		super(ctx, env);
		this.#exports = ctx.exports;
	}

	protected get containerTelemetrySurface(): string {
		return "workstation";
	}

	protected override async commandEnvironment() {
		if (this.#commandEnvironment) return this.#commandEnvironment;
		try {
			const response = await this.files.readFile(
				"/usr/local/share/tedix-command-env.json",
			);
			this.#commandEnvironment = await response.json<Record<string, string>>();
			return this.#commandEnvironment;
		} catch (error) {
			// A running container can still use the previous image during rollout.
			if (SandboxFileError.is(error) && error.code === "ENOENT") {
				const running = await this.container.inspect();
				if (running && running.image !== this.container.images.workstation)
					return undefined;
			}
			throw error;
		}
	}

	protected startOptions(): ContainerStartupOptions {
		return {
			image: this.container.images.workstation,
			instance: this.#publisher ? "standard-4" : "standard-2",
			// The publisher's computer holds no credential, binding or rule, so it
			// fetches the public repository and its packages directly.
			enableInternet: this.#publisher,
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

	/**
	 * Internal RPC for the cloud publisher, on an object made with
	 * `newUniqueId()`: no name exists that a tedi, lease or chat could derive.
	 */
	async preparePublisher(): Promise<void> {
		if (this.ctx.id.name || this.container.running)
			throw new Error("Publisher requires a disposable computer");
		await this.ctx.storage.put(PUBLISHER_KEY, true);
		this.#publisher = true;
	}

	async #ensureReady(): Promise<void> {
		this.#publisher ||= (await this.ctx.storage.get(PUBLISHER_KEY)) === true;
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
		this.#appliedPolicy = undefined;
		this.#commandEnvironment = undefined;
		if (this.#publisher) return;
		this.#outboundParams ??= await this.ctx.storage.get("outbound-params");
		const policy = JSON.stringify(this.#outboundParams);
		const outbound = this.#exports.WorkstationOutbound({
			props: {
				className: "TediWorkstationRuntimeSandbox",
				containerId: this.ctx.id.toString(),
				params: this.#outboundParams,
			},
		});
		await configureOutboundInterception(this.container, outbound);
		this.#appliedPolicy = policy;
	}

	async setOutboundPolicy(params: unknown): Promise<void> {
		await this.withContainerAccess(async () => {
			if (await this.ctx.storage.get(PUBLISHER_KEY))
				throw new Error("A publisher computer takes no workstation policy");
			// Every request registers its policy, usually the one in force already.
			// A container start applies the policy again before anything runs in it.
			if (
				this.container.running &&
				this.#appliedPolicy !== undefined &&
				this.#appliedPolicy === JSON.stringify(params)
			) {
				await this.afterContainerAccess();
				return;
			}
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
		return launchExecution(this.ctx.storage, this, request);
	}

	async readExecutionAssociation(executionId: string) {
		return readExecutionAssociation(this.ctx.storage, this, executionId);
	}

	getWorkstationIdentity() {
		return this.ctx.id.toString();
	}
}
