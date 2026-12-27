/**
 * Reports the health of a self-hosted installation to Tedix.
 *
 *   CORE_DATABASE_URL=<url> bun scripts/selfhost/report-health.ts --os-host os.example.test [--install-dir /opt/tedix/core]
 *
 * `--os-host` is the host in TEDIX_BUILD_OS_URL: OS answers 404 for any other.
 * Run it every two minutes on the machine that runs workerd, outside workerd
 * (a systemd timer or cron), so it can report a workerd that has stopped. It
 * asks each core Worker for `/health`, reads disk, memory and Postgres
 * connections, and writes one receipt straight to Postgres. OS shows it as
 * `installation-health` under Maintenance schedule health. If this script
 * stops too, that row turns "Late" after five minutes.
 * Exits 1 when it reported a failure, and 2 when no Worker answered at all, so
 * the service that runs it can restart a frozen workerd.
 */
import { readFileSync, statfsSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { createCoreStore } from "../../packages/db/src/core-store/client.ts";
import { recordPlatformCronExecutionFinish } from "../../packages/db/src/queries/platform-cron-executions/executions.ts";
import { readPostgresConnections } from "../../packages/db/src/queries/postgres-connections.ts";

const WORKERS = {
	api: 8787,
	os: 8788,
	"workspace-do": 8789,
	"tedi-runtime": 8790,
	mcp: 8791,
	"gateway-auth": 8792,
};
const FULL_PERCENT = 90;
const INTERVAL_MS = 120_000;

async function checkWorker(
	name: string,
	port: number,
): Promise<{ answered: boolean; problem: string | null }> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/health`, {
			headers: name === "os" && osHost ? { host: osHost } : {},
			signal: AbortSignal.timeout(10_000),
		});
		if (response.ok) return { answered: true, problem: null };
		let problem = `${name} answered ${response.status}`;
		if (name === "api") {
			const body = (await response.json().catch(() => null)) as {
				error?: unknown;
				message?: unknown;
			} | null;
			if (
				body?.error === "fleet_authority_mode_invalid" &&
				typeof body.message === "string"
			) {
				problem += ` (${body.message})`;
			}
		}
		return { answered: true, problem };
	} catch {
		return { answered: false, problem: `${name} did not answer` };
	}
}

function percent(used: number, total: number): number {
	return Math.round((used / total) * 100);
}

function memoryUsedPercent(): number {
	let available = freemem();
	if (process.platform === "linux") {
		// Page cache can be reclaimed, so count MemAvailable and not MemFree.
		const line = /^MemAvailable:\s+(\d+) kB$/m.exec(
			readFileSync("/proc/meminfo", "utf8"),
		);
		if (line) available = Number(line[1]) * 1024;
	}
	return percent(totalmem() - available, totalmem());
}

function arg(name: string): string | undefined {
	const index = process.argv.indexOf(`--${name}`);
	return index > 0 ? process.argv[index + 1] : undefined;
}

const installDir = arg("install-dir") ?? ".";
const osHost = arg("os-host");
const databaseUrl = process.env.CORE_DATABASE_URL;
if (!databaseUrl) throw new Error("Set CORE_DATABASE_URL");

const started = Date.now();
const checks = await Promise.all(
	Object.entries(WORKERS).map(([name, port]) => checkWorker(name, port)),
);
const problems = checks
	.map(({ problem }) => problem)
	.filter((problem) => problem !== null);
const workersHealthy = checks.length - problems.length;
const anyWorkerAnswered = checks.some(({ answered }) => answered);
if (!anyWorkerAnswered)
	problems.splice(0, problems.length, "No Worker answered");

const disk = statfsSync(installDir);
const diskUsedPercent = percent(disk.blocks - disk.bavail, disk.blocks);
const memoryPercent = memoryUsedPercent();
if (diskUsedPercent >= FULL_PERCENT)
	problems.push(`the disk is ${diskUsedPercent}% full`);
if (memoryPercent >= FULL_PERCENT)
	problems.push(`memory is ${memoryPercent}% used`);

const store = await createCoreStore({ CORE_DATABASE_URL: databaseUrl });
try {
	const connections = await readPostgresConnections(store.db);
	if (percent(connections.used, connections.max) >= FULL_PERCENT)
		problems.push(
			`${connections.used} of ${connections.max} database connections are in use`,
		);
	const finished = Date.now();
	await recordPlatformCronExecutionFinish(store.db, {
		id: crypto.randomUUID(),
		scheduleId: "installation-health",
		cron: "*/2 * * * *",
		scheduledAt: new Date(
			Math.floor(started / INTERVAL_MS) * INTERVAL_MS,
		).toISOString(),
		startedAt: new Date(started).toISOString(),
		finishedAt: new Date(finished).toISOString(),
		status: problems.length > 0 ? "failure" : "success",
		durationMs: finished - started,
		affectedRowCounts: {
			workersHealthy,
			diskUsedPercent,
			memoryUsedPercent: memoryPercent,
			databaseConnections: connections.used,
			databaseConnectionsMax: connections.max,
		},
		error: problems.length > 0 ? `${problems.join("; ")}.` : null,
	});
} finally {
	await store.close();
}
console.log(problems.length > 0 ? problems.join("; ") : "healthy");
if (!anyWorkerAnswered) process.exitCode = 2;
else if (problems.length > 0) process.exitCode = 1;
