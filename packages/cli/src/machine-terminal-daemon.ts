import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { parseJson } from "./parse-json";

/**
 * The small program that keeps terminals: `pi-env` (MIT, Earendil Inc.). Each
 * terminal it opens runs under a process of its own, so it outlives both this
 * program and the runner. This file unpacks the program from the CLI and
 * speaks the few requests of its documented protocol that terminals need.
 */

/** The program inside a macOS build of the CLI; other builds carry none. */
function embeddedDaemon(): Blob | undefined {
	return Bun.embeddedFiles.find((file) =>
		/pi-env[^/]*\.daemon$/.test((file as Blob & { name: string }).name),
	);
}

export function supportsMachineTerminals(): boolean {
	return process.platform === "darwin" && embeddedDaemon() !== undefined;
}

/** Unpacks the program next to the CLI's settings, once per version. */
export async function machineTerminalDaemon(
	configDir: string,
): Promise<string> {
	const embedded = embeddedDaemon();
	if (!embedded)
		throw new Error("This build of the Tedix CLI has no live terminals");
	const bytes = Buffer.from(await embedded.arrayBuffer());
	const digest = createHash("sha256").update(bytes).digest("hex");
	const folder = join(configDir, "bin");
	const name = `pi-env-${digest.slice(0, 16)}`;
	const path = join(folder, name);
	const present = await readFile(path).catch(() => undefined);
	if (!present?.equals(bytes)) {
		await mkdir(folder, { recursive: true, mode: 0o700 });
		const temporary = `${path}.${randomBytes(6).toString("hex")}`;
		await writeFile(temporary, bytes, { mode: 0o700 });
		await rename(temporary, path);
		// A terminal opened by an older version keeps running without its file.
		for (const old of await readdir(folder))
			if (old.startsWith("pi-env-") && old !== name)
				await rm(join(folder, old), { force: true });
	}
	await chmod(path, 0o700);
	return path;
}

const REQUEST = 1;
const RESULT = 2;
const ERROR = 3;
const EVENT = 4;
const CANCEL = 5;
const PING = 6;
const PING_MS = 5_000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export class TerminalDaemonError extends Error {
	constructor(
		message: string,
		/** The daemon's error code, or `lost` when it never answered. */
		readonly code: string,
	) {
		super(message);
	}
}

type Json = Record<string, unknown>;
export interface TerminalDaemonRequest {
	id: number;
	done: Promise<Json>;
	cancel(): void;
}
export interface TerminalDaemonConnection {
	request(
		op: string,
		fields?: Json,
		options?: {
			payload?: Uint8Array;
			onEvent?: (event: Json, bytes: Buffer) => void;
		},
	): TerminalDaemonRequest;
}

function frame(type: number, id: number, json: Json, payload?: Uint8Array) {
	const text = Buffer.from(JSON.stringify(json));
	const head = Buffer.alloc(13);
	head.writeUInt32BE(9 + text.length + (payload?.length ?? 0), 0);
	head.writeUInt8(type, 4);
	head.writeUInt32BE(id, 5);
	head.writeUInt32BE(text.length, 9);
	return Buffer.concat([head, text, payload ?? Buffer.alloc(0)]);
}

/**
 * Starts the program for one step, runs `use` and ends it again. Terminals it
 * opened stay. A request that got no answer rejects with code `lost`.
 */
export async function withTerminalDaemon<T>(
	options: { path: string; env: NodeJS.ProcessEnv; timeoutMs: number },
	use: (connection: TerminalDaemonConnection) => Promise<T>,
): Promise<T> {
	const token = randomBytes(16).toString("hex");
	const child: ChildProcess = spawn(options.path, ["serve", "--token", token], {
		env: options.env,
		stdio: ["pipe", "pipe", "ignore"],
	});
	const waiting = new Map<
		number,
		{
			resolve: (json: Json) => void;
			reject: (error: Error) => void;
			onEvent?: (event: Json, bytes: Buffer) => void;
		}
	>();
	let lost: TerminalDaemonError | undefined;
	const lose = (reason: string) => {
		lost ??= new TerminalDaemonError(reason, "lost");
		for (const request of waiting.values()) request.reject(lost);
		waiting.clear();
	};
	const sync = Buffer.from(`PI-ENV ${token}\n`);
	let synced = false;
	let buffered = Buffer.alloc(0);
	child.stdout!.on("data", (chunk: Buffer) => {
		buffered = Buffer.concat([buffered, chunk]);
		if (!synced) {
			const at = buffered.indexOf(sync);
			if (at < 0) return;
			synced = true;
			buffered = buffered.subarray(at + sync.length);
		}
		while (buffered.length >= 13) {
			const length = buffered.readUInt32BE(0);
			const jsonLength = buffered.readUInt32BE(9);
			if (length > MAX_FRAME_BYTES || jsonLength + 9 > length) {
				lose("The terminal program sent an unreadable answer");
				child.kill("SIGKILL");
				return;
			}
			if (buffered.length < length + 4) return;
			const type = buffered.readUInt8(4);
			const id = buffered.readUInt32BE(5);
			const parsed = parseJson(
				buffered.subarray(13, 13 + jsonLength).toString("utf8"),
			);
			const json = isRecord(parsed) ? parsed : {};
			const bytes = buffered.subarray(13 + jsonLength, length + 4);
			buffered = buffered.subarray(length + 4);
			const request = waiting.get(id);
			if (!request) continue;
			if (type === EVENT) request.onEvent?.(json, bytes);
			else if (type === RESULT || type === ERROR) {
				waiting.delete(id);
				if (type === RESULT) request.resolve(json);
				else
					request.reject(
						new TerminalDaemonError(
							String(json.message ?? json.code),
							String(json.code),
						),
					);
			}
		}
	});
	child.stdin!.on("error", () => {});
	child.on("error", (error) =>
		lose(`The terminal program could not start: ${error.message}`),
	);
	child.on("close", () => lose("The terminal program ended without an answer"));
	const deadline = setTimeout(() => {
		lose("The terminal program did not answer in time");
		child.kill("SIGKILL");
	}, options.timeoutMs);
	const ping = setInterval(
		() => child.stdin!.write(frame(PING, 0, {})),
		PING_MS,
	);
	let lastId = 0;
	const connection: TerminalDaemonConnection = {
		request(op, fields = {}, { payload, onEvent } = {}) {
			const id = ++lastId;
			const { promise, resolve, reject } = Promise.withResolvers<Json>();
			// A caller may stop waiting for a request it cancelled.
			promise.catch(() => {});
			if (lost) reject(lost);
			else {
				waiting.set(id, { resolve, reject, onEvent });
				child.stdin!.write(frame(REQUEST, id, { op, ...fields }, payload));
			}
			return {
				id,
				done: promise,
				cancel: () => {
					if (!lost) child.stdin!.write(frame(CANCEL, id, {}));
				},
			};
		},
	};
	try {
		const hello = await connection.request("hello", { protocol: 1 }).done;
		if (
			hello.protocol !== 1 ||
			!Array.isArray(hello.features) ||
			!hello.features.includes("keptPty")
		)
			throw new Error("The terminal program cannot keep terminals");
		return await use(connection);
	} finally {
		clearTimeout(deadline);
		clearInterval(ping);
		child.stdin!.end();
		child.unref();
	}
}
