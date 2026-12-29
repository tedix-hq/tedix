import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	freeLoopbackPort,
	runLocalPostgresSql,
	waitForPostgres,
} from "@tedix/db/test/local-postgres";

export interface NativePostgresOptions {
	/** A PostgreSQL 17 installation: holds bin/postgres, bin/initdb and bin/pg_ctl. */
	installation: string;
	/** The server's data directory; created on the first start and kept. */
	data: string;
	database: string;
	/** Extra `postgres -c` settings, without spaces. */
	settings?: string[];
}

const PASSWORD_FILE = "tedix-password";
/**
 * An empty database with its tables, made when the Mac app is packaged. One
 * file, because its thousands would slow every unpack and only a first start
 * needs them.
 */
export const PREPARED_DATA = "prepared-data.tar.gz";

type Server = Pick<NativePostgresOptions, "installation" | "data">;

function command(
	options: Server,
	program: "initdb" | "pg_ctl" | "postgres",
	args: string[],
	input?: string,
) {
	return spawnSync(join(options.installation, "bin", program), args, {
		encoding: "utf8",
		// pg_ctl hands its streams to the server, so only stderr of the tool is read.
		stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"],
		input,
		timeout: 120_000,
		// macOS refuses to start Postgres without a valid locale in the environment.
		env: {
			PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
			TMPDIR: process.env.TMPDIR,
			LC_ALL: "C",
		},
	});
}

const logFile = (options: Server) => `${options.data}.log`;

function failure(options: Server, label: string, stderr = "") {
	const log = existsSync(logFile(options))
		? readFileSync(logFile(options), "utf8").slice(-2_000)
		: "";
	return new Error(`${label}: ${`${stderr.trim()}\n${log.trim()}`.trim()}`);
}

/**
 * Builds the data directory beside its final place and renames it, so an
 * interrupted first start leaves nothing that looks finished. The server
 * asks for a password kept in that directory: other accounts on this Mac can
 * reach a loopback port, and a Postgres superuser can run programs.
 */
function initialize(options: NativePostgresOptions): void {
	if (existsSync(join(options.data, "PG_VERSION"))) return;
	mkdirSync(dirname(options.data), { recursive: true });
	const staging = mkdtempSync(`${options.data}-new-`);
	try {
		const password = randomBytes(24).toString("hex");
		const passwordFile = join(staging, "password");
		const data = join(staging, "data");
		writeFileSync(passwordFile, password, { mode: 0o600 });
		const prepared = join(options.installation, PREPARED_DATA);
		const result = existsSync(prepared)
			? copyPrepared(options, prepared, data, password)
			: command(options, "initdb", [
					`--pgdata=${data}`,
					"--username=postgres",
					`--pwfile=${passwordFile}`,
					"--auth=scram-sha-256",
					"--encoding=UTF8",
					// Built in: a macOS update cannot change its sort order under an index.
					"--locale-provider=builtin",
					"--builtin-locale=C.UTF-8",
					"--locale=C",
					"--text-search-config=pg_catalog.english",
				]);
		if (result.status !== 0)
			throw failure(
				options,
				"Could not create the local Postgres data",
				result.stderr || String(result.error ?? ""),
			);
		renameSync(passwordFile, join(data, PASSWORD_FILE));
		renameSync(data, options.data);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/** The copy gets its password before any server listens on it. */
function copyPrepared(
	options: Server,
	prepared: string,
	data: string,
	password: string,
) {
	mkdirSync(data, { mode: 0o700 });
	const unpacked = spawnSync("/usr/bin/tar", ["-xzf", prepared, "-C", data], {
		encoding: "utf8",
	});
	if (unpacked.status !== 0) return unpacked;
	return command(
		options,
		"postgres",
		["--single", "-D", data, "postgres"],
		`ALTER ROLE postgres PASSWORD '${password}'\n`,
	);
}

/**
 * Packaging only: adds the data a first start copies to an installation.
 * `fill` gets the server's address. Nobody keeps the password it is made with.
 */
export async function preparePostgresData(
	options: Omit<NativePostgresOptions, "data">,
	fill: (url: string) => void,
): Promise<void> {
	const prepared = join(options.installation, PREPARED_DATA);
	rmSync(prepared, { force: true });
	const work = mkdtempSync(join(tmpdir(), "tedix-prepared-data-"));
	const data = join(work, "data");
	try {
		const server = await startNativePostgres({
			...options,
			data,
			// Used log files would ship with the data.
			settings: ["wal_recycle=off", "min_wal_size=32MB", "max_wal_size=32MB"],
		});
		try {
			fill(server.url);
			await runLocalPostgresSql(server.url, "SELECT pg_switch_wal()");
		} finally {
			server.stop();
		}
		if (recordedPort(data) !== null)
			throw new Error("The prepared database did not stop");
		rmSync(join(data, PASSWORD_FILE));
		const packed = spawnSync(
			"/usr/bin/tar",
			["--no-mac-metadata", "--no-xattrs", "-czf", prepared, "-C", data, "."],
			{ encoding: "utf8" },
		);
		if (packed.status !== 0)
			throw new Error(`Packing the prepared database failed: ${packed.stderr}`);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** The port in `postmaster.pid` while the server it names is alive. */
function recordedPort(data: string): number | null {
	const pidFile = join(data, "postmaster.pid");
	try {
		const lines = readFileSync(pidFile, "utf8").split("\n");
		process.kill(Number(lines[0]), 0);
		// After a power cut another program can have the recorded process id, and
		// Postgres would then refuse to start for as long as that one runs.
		const { status, stdout } = spawnSync(
			"/bin/ps",
			["-ww", "-p", lines[0]!, "-o", "command="],
			{ encoding: "utf8" },
		);
		if (status === 0 && !stdout.includes("postgres")) {
			rmSync(pidFile);
			return null;
		}
		const port = Number(lines[3]);
		return Number.isInteger(port) && port > 0 ? port : null;
	} catch {
		return null;
	}
}

/** Fast, clean shutdown; a server that is not running is left alone. */
export function stopNativePostgres(options: Server): void {
	if (recordedPort(options.data) !== null)
		command(options, "pg_ctl", [
			"stop",
			`--pgdata=${options.data}`,
			"--mode=fast",
			// A busy Mac can need a minute to write everything down.
			"--timeout=100",
		]);
}

/**
 * Starts, or finds running, one Postgres server from programs on disk: no
 * Docker, account or system install. It listens on 127.0.0.1 only.
 */
export async function startNativePostgres(
	options: NativePostgresOptions,
): Promise<{ url: string; stop(): void }> {
	initialize(options);
	const password = readFileSync(
		join(options.data, PASSWORD_FILE),
		"utf8",
	).trim();
	const urlFor = (port: number, database: string) => {
		const url = new URL(`postgres://postgres@127.0.0.1:${port}/${database}`);
		url.password = password;
		return url.href;
	};
	const stop = () => stopNativePostgres(options);

	// A launcher that was killed leaves its server running, or still stopping.
	let port = recordedPort(options.data);
	if (port !== null) {
		const reachable = await waitForPostgres(
			urlFor(port, "postgres"),
			10_000,
		).then(
			() => true,
			() => false,
		);
		if (!reachable) {
			// A new server cannot start on this data before the old one has ended.
			stop();
			port = null;
		}
	}
	if (port === null) {
		port = await freeLoopbackPort();
		rmSync(logFile(options), { force: true });
		const result = command(options, "pg_ctl", [
			"start",
			"--wait",
			"--timeout=100",
			`--pgdata=${options.data}`,
			`--log=${logFile(options)}`,
			"--options",
			[
				"listen_addresses=127.0.0.1",
				`port=${port}`,
				// TCP only: a socket path in a home folder can exceed the length limit.
				"unix_socket_directories=",
				...(options.settings ?? []),
			]
				.map((setting) => `-c ${setting}`)
				.join(" "),
		]);
		if (result.status !== 0)
			throw failure(options, "Could not start local Postgres", result.stderr);
	}
	try {
		const admin = urlFor(port, "postgres");
		await waitForPostgres(admin);
		const [present] = await runLocalPostgresSql(
			admin,
			"SELECT 1 AS present FROM pg_database WHERE datname = $1",
			[options.database],
		);
		if (!present)
			await runLocalPostgresSql(admin, `CREATE DATABASE "${options.database}"`);
	} catch (error) {
		stop();
		throw error;
	}
	return { url: urlFor(port, options.database), stop };
}
