/**
 * Small concurrent load against a local API: N parallel authenticated
 * userProfile.getMine calls per round, R rounds. Prints latency percentiles
 * and the peak number of Postgres client connections seen while it ran.
 * Usage: bun scripts/local-load.ts <concurrency> <rounds> [apiUrl] [postgresUrl]
 */
import postgres from "postgres";

const [
	concurrency = "20",
	rounds = "5",
	api = "http://localhost:9876",
	pgUrl = `${["postgres", ""].join(":")}//postgres:local@127.0.0.1:55432/core`,
] = process.argv.slice(2);
const c = Number(concurrency);
const r = Number(rounds);
const sql = postgres(pgUrl, { max: 1 });
let peak = 0;
const poll = setInterval(async () => {
	const [row] = await sql<
		{ n: number }[]
	>`select count(*)::int as n from pg_stat_activity where datname = 'core' and pid <> pg_backend_pid() and backend_type = 'client backend' and usename = 'postgres' and application_name <> 'psql'`;
	peak = Math.max(peak, row?.n ?? 0);
}, 20);

async function call(): Promise<number> {
	const started = performance.now();
	const response = await fetch(`${api}/rpc/userProfile/getMine`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer tedix-local-demo",
		},
		body: JSON.stringify({ json: {} }),
	});
	await response.text();
	if (response.status !== 200) throw new Error(`status ${response.status}`);
	return performance.now() - started;
}

await call(); // warm the isolate
const latencies: number[] = [];
let failures = 0;
const wall = performance.now();
for (let i = 0; i < r; i++) {
	const results = await Promise.allSettled(Array.from({ length: c }, call));
	for (const x of results)
		x.status === "fulfilled" ? latencies.push(x.value) : failures++;
}
const elapsed = performance.now() - wall;
clearInterval(poll);
await sql.end();
latencies.sort((a, b) => a - b);
const q = (p: number) =>
	Math.round(
		latencies[
			Math.min(latencies.length - 1, Math.floor(p * latencies.length))
		] ?? 0,
	);
console.log(
	JSON.stringify({
		concurrency: c,
		rounds: r,
		ok: latencies.length,
		failures,
		p50_ms: q(0.5),
		p95_ms: q(0.95),
		max_ms: q(1),
		rps: Math.round((latencies.length / elapsed) * 1000),
		peak_pg_connections: peak,
	}),
);
