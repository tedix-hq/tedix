import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import postgres from "postgres";

/** The major version production runs; the self-host harness uses the same image. */
export const LOCAL_POSTGRES_IMAGE = "postgres:17";
const READY_TIMEOUT_MS = 90_000;

export interface LocalPostgres {
	/** Loopback URL of the server's default database. */
	url: string;
	container: string;
	/** Fast shutdown. `remove` also deletes the container and its data volume. */
	stop(options?: { remove?: boolean }): void;
}

export interface LocalPostgresOptions {
	/** Docker container name; one name is one server. */
	container: string;
	/** Named volume that keeps the data across restarts. Omit for a throwaway server in memory. */
	volume?: string;
	database?: string;
	/** Extra `postgres -c` settings, for example `max_connections=400`. */
	settings?: string[];
}

export function docker(args: string[]) {
	return spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
}

/** Docker is the one prerequisite: no Postgres install, account or login. */
export function assertDockerAvailable(): void {
	const info = docker(["info", "--format", "{{.ServerVersion}}"]);
	if (info.stderr?.includes("permission denied"))
		throw new Error(
			"Docker is running, but your user may not use it. On Linux, run `sudo usermod -aG docker $USER`, sign out and in again, then rerun.",
		);
	if (info.error || info.status !== 0)
		throw new Error(
			"Local Postgres needs Docker. Install and start Docker (Docker Desktop, OrbStack or Colima on a Mac), then rerun. " +
				"To use a Postgres server you already run instead, set TEST_POSTGRES_URL (tests) or TEDIX_LOCAL_CORE_DATABASE_URL (bun run-local) to its loopback URL.",
		);
}

export function freeLoopbackPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close((error) => (error ? reject(error) : resolve(port)));
		});
	});
}

export function publishedPort(container: string): number | null {
	const result = docker(["port", container, "5432/tcp"]);
	const port = Number(result.stdout?.trim().split("\n")[0]?.split(":").pop());
	return result.status === 0 && Number.isInteger(port) && port > 0
		? port
		: null;
}

function containerState(container: string): "running" | "stopped" | null {
	const result = docker([
		"inspect",
		"--format",
		"{{.State.Running}}",
		container,
	]);
	if (result.status !== 0) return null;
	return result.stdout.trim() === "true" ? "running" : "stopped";
}

/** Waits until the server accepts TCP queries; the image's init server listens on a socket only. */
export async function waitForPostgres(
	url: string,
	timeoutMs = READY_TIMEOUT_MS,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let last: unknown;
	while (Date.now() < deadline) {
		const sql = postgres(url, {
			max: 1,
			connect_timeout: 2,
			onnotice: () => {},
		});
		try {
			await sql`select 1`;
			return;
		} catch (error) {
			last = error;
			await new Promise((resolve) => setTimeout(resolve, 250));
		} finally {
			await sql.end({ timeout: 0 });
		}
	}
	throw new Error(
		`Local Postgres did not accept connections within ${timeoutMs} ms: ${last instanceof Error ? last.message : String(last)}`,
	);
}

/** Runs SQL on a local server: one statement with parameters, or several without. */
export async function runLocalPostgresSql(
	url: string,
	text: string,
	params: (string | number | null)[] = [],
): Promise<Record<string, unknown>[]> {
	const sql = postgres(url, { max: 1, onnotice: () => {} });
	try {
		// Without parameters postgres.js uses the simple protocol, which runs several statements.
		const rows = params.length
			? await sql.unsafe(text, params)
			: await sql.unsafe(text);
		return [...rows];
	} finally {
		await sql.end();
	}
}

/**
 * Starts (or reuses) one disposable Postgres server in Docker, published on a
 * loopback port only. Trust authentication keeps credentials out of local
 * state; nothing outside this computer can reach the port.
 */
export async function startLocalPostgres(
	options: LocalPostgresOptions,
): Promise<LocalPostgres> {
	assertDockerAvailable();
	const database = options.database ?? "postgres";
	const { container } = options;
	let state = containerState(container);
	if (state === "stopped" && docker(["start", container]).status !== 0) {
		// Its published port may be taken now. The data lives in the volume.
		docker(["rm", "-f", container]);
		state = null;
	}
	if (state === null) {
		const port = await freeLoopbackPort();
		const run = docker([
			"run",
			"--detach",
			"--name",
			container,
			"--label",
			"dev.tedix.local-postgres=1",
			"--publish",
			`127.0.0.1:${port}:5432`,
			"--env",
			"POSTGRES_HOST_AUTH_METHOD=trust",
			"--env",
			`POSTGRES_DB=${database}`,
			...(options.volume
				? ["--volume", `${options.volume}:/var/lib/postgresql/data`]
				: ["--tmpfs", "/var/lib/postgresql/data"]),
			LOCAL_POSTGRES_IMAGE,
			...(options.settings ?? []).flatMap((setting) => ["-c", setting]),
		]);
		if (run.status !== 0)
			throw new Error(
				`Could not start local Postgres (${container}): ${(run.stderr || run.stdout || String(run.error)).trim()}`,
			);
	}
	const port = publishedPort(container);
	if (!port)
		throw new Error(`Local Postgres ${container} publishes no loopback port`);
	const url = `postgres://postgres@127.0.0.1:${port}/${database}`;
	try {
		await waitForPostgres(url);
	} catch (error) {
		const logs = docker(["logs", "--tail", "20", container]);
		throw new Error(
			`${(error as Error).message}\n${(logs.stdout + logs.stderr).trim()}`,
		);
	}
	return {
		url,
		container,
		stop: ({ remove = false } = {}) => {
			// The image stops Postgres with SIGINT: a fast, clean shutdown.
			docker(["stop", "--time", "20", container]);
			if (!remove) return;
			docker(["rm", "-f", "--volumes", container]);
			if (options.volume) docker(["volume", "rm", "-f", options.volume]);
		},
	};
}
