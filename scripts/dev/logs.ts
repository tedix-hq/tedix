import {
	compactRow,
	type LogEvent,
	requestKey,
	workerErrors,
} from "./logs-compact.ts";
import {
	buildQuery,
	filterGatewayEvents,
	usage,
	wantsHelp,
} from "./logs-query.ts";

if (import.meta.main) {
	try {
		if (wantsHelp(Bun.argv.slice(2))) {
			console.log(usage);
			process.exit(0);
		}
		const { query, service, gatewayText } = buildQuery(Bun.argv.slice(2));
		console.error(`Service: ${service ?? "all Workers"}`);
		const child = Bun.spawn(
			["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(query)],
			{
				stdout: "pipe",
				stderr: "inherit",
				env: process.env,
			},
		);
		const output = await new Response(child.stdout).text();
		if ((await child.exited) !== 0)
			throw new Error(
				"cf telemetry query failed; check the existing cf login and account selection.",
			);
		const result = JSON.parse(output);
		if (
			result.run?.status !== "COMPLETED" ||
			!Array.isArray(result.events?.events)
		)
			throw new Error("cf did not return a completed events query.");
		const events = filterGatewayEvents<LogEvent>(
			result.events.events,
			gatewayText,
		);
		const errors = workerErrors(events);
		for (const event of events) {
			const key = event.$workers?.outcome === "exception" && requestKey(event);
			console.log(compactRow(event, key ? errors.get(key) : undefined));
		}
		console.error(
			`${events.length} events; ${new Date(query.timeframe.from).toISOString()} to ${new Date(query.timeframe.to).toISOString()}`,
		);
		if (result.events.events.length >= query.limit)
			console.error(
				"Limit reached; narrow the window or raise --limit (max 1000). Results may be incomplete.",
			);
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
