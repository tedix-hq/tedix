import { Files, SandboxFileError } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import {
	commandOutput,
	DEFAULT_MAX_BYTES,
	readFileTail,
	type SandboxCommand,
	type SandboxExecOptions,
} from "./container-exec";
import { ProcessStore } from "./sandbox-process";

export type { SandboxCommand, SandboxExecOptions } from "./container-exec";
export {
	ManagedProcess,
	ProcessWaitTimeoutError,
	type NativeProcess,
	type NativeProcessOutput,
	type NativeProcessStatus,
} from "./sandbox-process";

export abstract class NativeContainerSandbox<Env> extends DurableObject<Env> {
	protected readonly container: Container;
	protected readonly files: Files;
	readonly #processes: ProcessStore;
	#startup?: Promise<void>;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const container = ctx.container;
		if (!container) throw new Error("Container attachment is unavailable");
		this.container = container;
		this.files = new Files(container);
		this.#processes = new ProcessStore(container, this.files);
		if (container.running) {
			void ctx.blockConcurrencyWhile(() =>
				container.setInactivityTimeout(this.inactivityTimeoutMs),
			);
		}
	}

	protected get inactivityTimeoutMs(): number {
		return 10 * 60 * 1000;
	}

	protected abstract startOptions(): ContainerStartupOptions;
	protected abstract get containerTelemetrySurface(): string;

	protected async startContainer(): Promise<void> {
		this.container.start(this.startOptions());
	}

	protected async configureContainer(): Promise<void> {}

	protected async afterContainerAccess(): Promise<void> {}

	protected async ensureContainer(): Promise<void> {
		if (!this.#startup && !this.container.running)
			this.#startup = this.#startAndConfigure().finally(() => {
				this.#startup = undefined;
			});
		await this.#startup;
		await this.afterContainerAccess();
	}

	async #startAndConfigure(): Promise<void> {
		const startedAt = Date.now();
		try {
			await this.startContainer();
			await this.configureContainer();
			await this.container.setInactivityTimeout(this.inactivityTimeoutMs);
			console.info({
				component: "tedix.container.runtime",
				event: "container.ready",
				surface: this.containerTelemetrySurface,
				durationMs: Date.now() - startedAt,
			});
		} catch (error) {
			console.error({
				component: "tedix.container.runtime",
				event: "container.start_failed",
				surface: this.containerTelemetrySurface,
				durationMs: Date.now() - startedAt,
			});
			throw error;
		}
	}

	protected withContainerAccess<T>(operation: () => Promise<T>): Promise<T> {
		return operation();
	}

	#accessContainer<T>(operation: () => Promise<T>): Promise<T> {
		return this.withContainerAccess(async () => {
			await this.ensureContainer();
			return operation();
		});
	}

	protected hasActiveProcesses(): Promise<boolean> {
		return this.#processes.hasActiveProcesses();
	}

	protected async commandEnvironment(): Promise<
		Record<string, string> | undefined
	> {
		return undefined;
	}

	async exec(command: SandboxCommand, options: SandboxExecOptions = {}) {
		return this.startProcess(crypto.randomUUID(), command, options);
	}

	async startProcess(
		id: string,
		command: SandboxCommand,
		options: SandboxExecOptions = {},
	) {
		return this.#accessContainer(async () => {
			const defaults = await this.commandEnvironment();
			return this.#processes.start(
				id,
				command,
				defaults
					? { ...options, env: { ...defaults, ...options.env } }
					: options,
			);
		});
	}

	async getProcess(id: string) {
		if (!this.container.running) return null;
		return this.#processes.get(id);
	}

	async deleteProcess(id: string): Promise<void> {
		if (!this.container.running) return;
		await this.#processes.remove(id);
	}

	async readFile(
		path: string,
		options: { encoding: "none" },
	): Promise<{ content: Uint8Array; size: number }>;
	async readFile(
		path: string,
		options?: { encoding?: "utf8" },
	): Promise<{ content: string; size: number }>;
	async readFile(
		path: string,
		options: { encoding?: "utf8" | "none" } = {},
	): Promise<{ content: string | Uint8Array; size: number }> {
		return this.#accessContainer(async () => {
			const response = await this.files.readFile(path);
			const bytes = new Uint8Array(await response.arrayBuffer());
			const content =
				options.encoding === "none" ? bytes : new TextDecoder().decode(bytes);
			return { content, size: bytes.byteLength };
		});
	}

	async readFileTail(
		path: string,
		limit: number,
	): Promise<{ text: string; bytes: number; truncated: boolean }> {
		if (!Number.isSafeInteger(limit) || limit < 0 || limit > DEFAULT_MAX_BYTES)
			throw new Error("Invalid file tail byte limit");
		return this.#accessContainer(() =>
			readFileTail(this.container, path, limit),
		);
	}

	async writeFile(
		path: string,
		content: string | ArrayBuffer | ArrayBufferView | Blob,
	) {
		await this.#accessContainer(() => this.files.writeFile(path, content));
	}

	async mkdir(path: string, options: { recursive?: boolean } = {}) {
		await this.#accessContainer(() => this.files.mkdir(path, options));
	}

	async deleteFile(path: string) {
		await this.#accessContainer(() =>
			this.files.remove(path, { recursive: true, force: true }),
		);
	}

	async pathExists(path: string): Promise<boolean> {
		return this.#accessContainer(async () => {
			try {
				await this.files.stat(path);
				return true;
			} catch (error) {
				if (SandboxFileError.is(error) && error.code === "ENOENT") return false;
				throw error;
			}
		});
	}

	async renamePath(from: string, to: string): Promise<void> {
		await this.#accessContainer(async () => {
			const result = await commandOutput(this.container, [
				"mv",
				"--",
				from,
				to,
			]);
			if (result.exitCode !== 0)
				throw new Error(result.stderr || "Rename failed");
		});
	}

	async listFiles(
		path: string,
		options: { recursive?: boolean; includeHidden?: boolean } = {},
	) {
		const entries: Array<{
			path: string;
			relativePath: string;
			type: string;
			size?: number;
		}> = [];
		const walk = async (directory: string) => {
			for (const entry of await this.files.readDirectory(directory)) {
				const child = `${directory.replace(/\/$/, "")}/${entry.name}`;
				const info =
					entry.type === "file" ? await this.files.stat(child) : null;
				entries.push({
					path: child,
					relativePath: child.slice(path.replace(/\/$/, "").length + 1),
					type: entry.type,
					size: info?.size === undefined ? undefined : Number(info.size),
				});
				if (options.recursive && entry.type === "directory") await walk(child);
			}
		};
		return this.#accessContainer(async () => {
			await walk(path);
			return entries;
		});
	}

	async containerFetch(
		input: Request | string,
		init?: RequestInit | number,
		port = 3000,
	) {
		const requestInit = typeof init === "number" ? undefined : init;
		const targetPort = typeof init === "number" ? init : port;
		return this.#accessContainer(() =>
			this.container
				.getTcpPort(targetPort)
				.fetch(
					input instanceof Request ? input : new Request(input, requestInit),
				),
		);
	}

	async destroy(): Promise<void> {
		if (this.container.running) await this.container.destroy();
	}

	isRuntimeActive(): boolean {
		return this.container.running;
	}
}
