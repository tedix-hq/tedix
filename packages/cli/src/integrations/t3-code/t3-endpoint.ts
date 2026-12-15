import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { laneChildEnv } from "../../lane-child-env";
import { agentProcess } from "../../agent-process";
import { answerDeadline } from "../../answer-deadline";
import { T3Connection, T3Slow, T3Unavailable } from "./t3-connection";
import { sessionSchema } from "./t3-schemas";

export const minimumT3Version = "0.1.13";
const minimumT3VersionParts = [0, 1, 13] as const;

export function isCompatibleT3Version(raw: string): boolean {
	const match = raw
		.trim()
		.match(/^(?:t3\s+v)?(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)?$/);
	if (!match) return false;
	const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
	for (let index = 0; index < 3; index++) {
		if (parts[index]! > minimumT3VersionParts[index]!) return true;
		if (parts[index]! < minimumT3VersionParts[index]!) return false;
	}
	return true;
}
export const requestTimeout = 15_000;
/**
 * A start-up call (version check, bearer) spawns the T3 CLI, which waits on
 * T3's busy store; it gets longer than a read before the run is skipped.
 */
const startupTimeout = 60_000;
/** The CLI version only changes on an upgrade, so check it this seldom. */
const versionCheckTtl = 15 * 60_000;
/** One bearer per runner process; T3 closes the socket when it expires. */
const sessionTtl = "12h";

export function t3Command(env = process.env) {
	const home = homedir();
	const t3Bin = join(env.T3CODE_HOME || join(home, ".t3"), "bin", "t3");
	const local = join(home, ".local", "bin", "t3");
	return (
		env.T3CODE_CLI_PATH ||
		(existsSync(t3Bin) ? t3Bin : existsSync(local) ? local : "t3")
	);
}

export async function t3Cli(
	args: string[],
	cwd?: string,
	input?: string,
	timeoutMs = requestTimeout,
) {
	const result = await agentProcess(t3Command(), args, {
		cwd,
		env: laneChildEnv(),
		timeoutMs,
		input,
	});
	if (result.error?.code === "ENOENT")
		throw Object.assign(new Error("T3 CLI is missing"), { code: "ENOENT" });
	if (result.error?.code === "ETIMEDOUT" || result.signal)
		throw new T3Unavailable(
			`T3 ${args.slice(0, 2).join(" ")} did not answer within ${timeoutMs / 1000} s`,
		);
	if (result.error) throw result.error;
	if (result.status !== 0) throw t3CliFailure(args, result.stderr);
	return result.stdout.trim();
}

const transientT3Failure =
	/database (?:is )?(?:locked|busy)|SQLITE_BUSY|ECONNREFUSED|ECONNRESET|timed? ?out/i;

/**
 * T3's local SQLite store fails a statement under load (JSON-RPC -32603,
 * "Failed to execute statement") without saying why. The same call usually
 * works moments later.
 */
const statementFailure = /Failed to execute statement/i;

export function isT3StatementFailure(error: unknown) {
	return error instanceof Error && statementFailure.test(error.message);
}

/** Keep the cause T3 logged: its stderr names the SQLite error behind the headline. */
export function t3CliFailure(args: string[], stderr: string) {
	const lines = stderr.split("\n");
	const label = args.slice(0, 2).join(" ");
	if (statementFailure.test(stderr)) {
		const rows = lines.map((line) => line.trim()).filter(Boolean);
		const headline = rows.find((line) => statementFailure.test(line));
		const detail = [
			headline,
			...rows.filter((line) => line !== headline).slice(-4),
		]
			.join(" | ")
			.slice(0, 600);
		console.error(`[t3] ${label} failed in T3's store: ${detail}`);
		return new T3Unavailable(`T3 ${label} failed: ${detail}`);
	}
	// Under load T3's SQLite database is busy; its log lines may carry the only reason.
	const busy = lines.find((line) => transientT3Failure.test(line));
	if (busy) return new T3Unavailable(busy.trim().slice(0, 350));
	return new Error(
		lines.find((line) => !line.startsWith("[") && line.trim())?.slice(0, 350) ??
			`T3 ${label} failed`,
	);
}

let cliChecked: { key: string; at: number } | undefined;

async function resolveT3Endpoint(key: string) {
	if (
		!cliChecked ||
		cliChecked.key !== key ||
		Date.now() - cliChecked.at > versionCheckTtl
	) {
		const version = await t3Cli(
			["--version"],
			undefined,
			undefined,
			startupTimeout,
		);
		if (!isCompatibleT3Version(version))
			throw new Error(
				`T3 CLI ${minimumT3Version} or newer required (found ${version || "unknown"})`,
			);
		cliChecked = { key, at: Date.now() };
	}
	const root = process.env.T3CODE_HOME || join(homedir(), ".t3");
	let runtime: { origin: string; serverVersion: string };
	try {
		runtime = z
			.object({ origin: z.url(), serverVersion: z.string() })
			.parse(
				JSON.parse(
					readFileSync(join(root, "userdata", "server-runtime.json"), "utf8"),
				),
			);
	} catch {
		throw new Error(
			"No running T3 server found. Open T3 Code or run t3 serve.",
		);
	}
	const url = new URL(runtime.origin);
	if (
		url.protocol !== "http:" ||
		!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
		url.username ||
		url.password ||
		!url.port
	)
		throw new Error("T3 must advertise a local loopback server");
	if (!isCompatibleT3Version(runtime.serverVersion))
		throw new Error(
			`T3 server ${minimumT3Version} or newer required (found ${runtime.serverVersion})`,
		);
	url.protocol = "ws:";
	url.pathname = "/ws";
	url.search = "?orchestrationProtocol=2";
	return { url, version: runtime.serverVersion };
}

export let endpointCache:
	| { url: URL; version: string; at: number; key: string }
	| undefined;

let resolving: { key: string; read: Promise<void> } | undefined;

/**
 * Re-read T3's advertised server each minute; the CLI check is cached longer.
 * Preparations that start together share one check instead of each spawning
 * the T3 CLI against a busy T3.
 */
export async function t3Endpoint() {
	const key = JSON.stringify([t3Command(), process.env.T3CODE_HOME]);
	if (
		!endpointCache ||
		endpointCache.key !== key ||
		Date.now() - endpointCache.at > 60_000
	) {
		if (resolving?.key !== key) {
			const read = resolveT3Endpoint(key)
				.then((resolved) => {
					endpointCache = { ...resolved, at: Date.now(), key };
				})
				.finally(() => {
					if (resolving?.read === read) resolving = undefined;
				});
			resolving = { key, read };
		}
		await resolving.read;
	}
	return new URL(endpointCache!.url);
}

/** Shared by every thread this process drives, with one bearer; see T3Connection. */
export const connection = new T3Connection({
	endpoint: t3Endpoint,
	async issue() {
		try {
			return sessionSchema.parse(
				JSON.parse(
					await t3Cli(
						[
							"auth",
							"session",
							"issue",
							"--ttl",
							sessionTtl,
							"--label",
							"Tedix runner",
							"--scope",
							"orchestration:read",
							"--scope",
							"orchestration:operate",
							"--json",
						],
						undefined,
						undefined,
						startupTimeout,
					),
				),
			);
		} catch (error) {
			// T3's database is busy under load ("database is locked"); try again later.
			throw error instanceof T3Unavailable
				? error
				: new T3Unavailable(
						`T3 session could not be issued: ${String(error).slice(0, 200)}`,
					);
		}
	},
	async revoke(sessionId) {
		await t3Cli(["auth", "session", "revoke", sessionId]);
	},
});

/**
 * Requests share this process's T3 connection. A snapshot of a stream opens a
 * temporary socket with that connection's bearer, so it spawns no T3 CLI.
 */
export async function t3Rpc(
	endpoint: URL,
	tag: string,
	payload: object,
	mode: "read" | "snapshot" | "write" = "read",
) {
	if (mode !== "snapshot") return connection.request(tag, payload);
	const token = await connection.bearer();
	return await new Promise<unknown>((resolve, reject) => {
		let opened = false;
		const socket = new WebSocket(endpoint, {
			headers: { Authorization: `Bearer ${token}` },
		});
		const finish = (
			error?: string | Error,
			value?: unknown,
			unavailable = true,
		) => {
			cancel();
			socket.onclose = null;
			socket.close();
			if (error instanceof Error) reject(error);
			else if (error)
				reject(unavailable ? new T3Unavailable(error) : new Error(error));
			else resolve(value);
		};
		const cancel = answerDeadline(requestTimeout, () =>
			finish(new T3Slow(`${tag} snapshot`, requestTimeout)),
		);
		socket.onopen = () => {
			opened = true;
			socket.send(
				JSON.stringify({
					_tag: "Request",
					id: "1",
					tag,
					payload,
					headers: [],
				}),
			);
		};
		socket.onmessage = ({ data }) => {
			try {
				const message = JSON.parse(String(data));
				if (message.requestId !== "1") return;
				if (message._tag === "Exit")
					return message.exit?._tag === "Success"
						? finish(undefined, message.exit.value)
						: finish(`T3 server refused ${tag}`, undefined, false);
				if (message._tag === "Chunk" && mode === "snapshot")
					finish(undefined, message.values?.[0]);
			} catch {
				finish("T3 server returned an invalid response", undefined, false);
			}
		};
		socket.onerror = () => {
			if (!opened) connection.rejected(token);
			finish("T3 server is unreachable");
		};
		socket.onclose = () => finish("T3 server closed the connection");
	});
}

// The bearer outlives idle sockets; revoke it once this process has nothing left to do.
process.once("beforeExit", () => connection.close());
