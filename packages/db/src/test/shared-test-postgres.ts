import { createHash, randomInt } from "node:crypto";
import postgres from "postgres";
import {
	assertDockerAvailable,
	docker,
	freeLoopbackPort,
	LOCAL_POSTGRES_IMAGE,
	publishedPort,
} from "./local-postgres";

/**
 * One throwaway Postgres server for every test run on this computer. Each test
 * process that uses it keeps one session open holding two advisory locks. The
 * operating system closes that session however the process ends, SIGKILL
 * included, and a watcher inside the container stops the server, which removes
 * itself, once nobody has held a lock for a while.
 */

/** Held shared by every owner; the watcher takes it exclusively to close. */
const SERVER_LOCK = 727_001;
/** `(OWNERS_LOCK, owner)`: which owners are alive. */
const OWNERS_LOCK = 727_002;
const CHECK_SECONDS = 5;
/** Checks without an owner before its databases, then the server, go. */
const IDLE_CHECKS = 18;
const PING_MS = 5_000;
const READY_TIMEOUT_MS = 180_000;
/** A `docker run` still between create and start is younger than this. */
const UNSTARTED_GRACE_MS = 30_000;

/** Set beside TEST_POSTGRES_URL so test databases carry their owner's number. */
export const TEST_OWNER_ENV = "TEDIX_TEST_OWNER";

const SETTINGS = [
	"max_connections=1000",
	"fsync=off",
	"synchronous_commit=off",
	"full_page_writes=off",
];

// A killed run also leaves its databases, and other runs may keep the server
// up for hours. DROP without FORCE never removes one that is still in use.
const WATCHER = `
declare -A missing
idle=0
query() { psql -U postgres -d postgres -XAtc "$1" 2>/dev/null; }
while sleep ${CHECK_SECONDS}; do
	owners=$(query "SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND classid = ${OWNERS_LOCK} AND objsubid = 2") || continue
	for db in $(query "SELECT datname FROM pg_database WHERE datname ~ '^tedix_test_o[0-9]+_'"); do
		owner=\${db#tedix_test_o}
		if grep -qx "\${owner%%_*}" <<<"$owners"; then unset "missing[$db]"; continue; fi
		missing[$db]=$((\${missing[$db]:-0} + 1))
		if ((missing[$db] >= ${IDLE_CHECKS})); then query "DROP DATABASE IF EXISTS \\"$db\\""; fi
	done
	if [[ -n $owners ]]; then idle=0; continue; fi
	idle=$((idle + 1))
	((idle >= ${IDLE_CHECKS})) || continue
	# The lock stays held while the server stops, so no new owner can join it.
	printf '%s\\n' 'SELECT pg_try_advisory_lock(${SERVER_LOCK}) AS closing \\gset' '\\if :closing' \\
		'\\! kill -INT "$(head -n 1 "$PGDATA/postmaster.pid")"; sleep 30' '\\endif' |
		psql -U postgres -d postgres -X >/dev/null 2>&1
done
`;

const START = `( ${WATCHER} ) &
exec docker-entrypoint.sh postgres "$@"`;

/** A different image, settings or watcher gets a server of its own. */
const CONTAINER = `tedix-test-pg-shared-${createHash("sha256")
	.update([LOCAL_POSTGRES_IMAGE, ...SETTINGS, START].join("\n"))
	.digest("hex")
	.slice(0, 10)}`;

export interface TestPostgres {
	url: string;
	/** This process's number on the server. */
	owner: number;
	/** Lets go of the server. It ends itself when no owner is left. */
	stop(): Promise<void>;
}

/** Creates the container, or clears one that will never serve. */
async function ensureContainer(): Promise<void> {
	const found = docker([
		"inspect",
		"--format",
		"{{.State.Status}} {{.Created}}",
		CONTAINER,
	]);
	if (found.status === 0) {
		const [status, created] = found.stdout.trim().split(" ");
		const unstarted =
			status === "created" &&
			Date.now() - Date.parse(created!) > UNSTARTED_GRACE_MS;
		if (unstarted || status === "exited" || status === "dead")
			docker(["rm", "-f", "--volumes", CONTAINER]);
		return;
	}
	const port = await freeLoopbackPort();
	const run = docker([
		"run",
		"--detach",
		"--rm",
		// The watcher is not a Postgres child: the postmaster must not reap it.
		"--init",
		"--name",
		CONTAINER,
		"--label",
		"dev.tedix.local-postgres=1",
		"--publish",
		`127.0.0.1:${port}:5432`,
		"--env",
		"POSTGRES_HOST_AUTH_METHOD=trust",
		"--tmpfs",
		"/var/lib/postgresql/data",
		"--entrypoint",
		"bash",
		LOCAL_POSTGRES_IMAGE,
		"-c",
		START,
		"postgres",
		...SETTINGS.flatMap((setting) => ["-c", setting]),
	]);
	// Another run creating it first, or taking the port, is retried.
	const problem = (run.stderr || String(run.error ?? "")).trim();
	if (run.status !== 0 && !/already in use|port is already/i.test(problem))
		throw new Error(`Could not start the test Postgres server: ${problem}`);
}

/** Opens the session that keeps the server alive, or null while it cannot. */
async function join(url: string, owner: number) {
	const sql = postgres(url, {
		max: 1,
		connect_timeout: 2,
		max_lifetime: null,
		onnotice: () => {},
	});
	const hold = async () => {
		const [row] = await sql`
			SELECT CASE WHEN pg_try_advisory_lock_shared(${SERVER_LOCK})
				THEN pg_advisory_lock_shared(${OWNERS_LOCK}, ${owner}) IS NOT NULL
				ELSE false END AS held`;
		return row!.held === true;
	};
	try {
		if (await hold()) return { sql, hold };
	} catch {
		// Still starting, or stopping.
	}
	await sql.end({ timeout: 0 });
	return null;
}

export async function startTestPostgres(): Promise<TestPostgres> {
	assertDockerAvailable();
	const owner = randomInt(1, 2 ** 31 - 1);
	const deadline = Date.now() + READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		await ensureContainer();
		const port = publishedPort(CONTAINER);
		const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
		const session = port ? await join(url, owner) : null;
		if (session) {
			// Takes the locks again if the server ever dropped the session.
			const ping = setInterval(() => {
				void session.sql`
					SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND classid = ${OWNERS_LOCK}`
					.then((rows) => (rows.length ? true : session.hold()))
					.catch(() => undefined);
			}, PING_MS);
			ping.unref();
			return {
				url,
				owner,
				stop: async () => {
					clearInterval(ping);
					await session.sql.end({ timeout: 5 });
				},
			};
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	const logs = docker(["logs", "--tail", "20", CONTAINER]);
	throw new Error(
		`The test Postgres server ${CONTAINER} did not accept connections within ${READY_TIMEOUT_MS} ms\n${(logs.stdout + logs.stderr).trim()}`,
	);
}
