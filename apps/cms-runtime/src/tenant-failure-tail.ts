import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { cmsAuthRejectionCodes } from "./session-broker";

function safeTailFrame(stack: string | undefined): string | undefined {
	const line = stack?.split("\n").at(1);
	const match = line?.match(/^\s*at\s+([\w.$<>]+)\s+\(([\w./:@-]+:\d+:\d+)\)/);
	return match ? `${match[1]} @ ${match[2]}` : undefined;
}

/** Dynamic Worker console output is otherwise discarded by Worker Loader. */
export class TenantRuntimeFailureTail extends WorkerEntrypoint<
	Env,
	{ slug: string }
> {
	async tail(events: TraceItem[]): Promise<void> {
		for (const event of events) {
			const response =
				event.event && "response" in event.event
					? event.event.response
					: undefined;
			const status = response?.status;
			const authRejectionCodes = cmsAuthRejectionCodes(event.logs);
			const failed =
				(status !== undefined && status >= 500) ||
				event.exceptions.length > 0 ||
				event.logs.some((log) => log.level === "error") ||
				event.outcome !== "ok";
			if (!failed && authRejectionCodes.length === 0) continue;
			const level =
				!failed && status !== undefined && status >= 400 && status < 500
					? "warn"
					: "error";
			// Keep tenant content, request URLs, SQL and error messages out of the
			// parent Logpush stream. Names and source frames locate failing code.
			console[level]("[cms-runtime] tenant worker failure", {
				tenant: this.ctx.props.slug,
				status,
				outcome: event.outcome,
				wallMs: event.wallTime,
				exceptions: event.exceptions.map((error) => ({
					name: error.name,
					frame: safeTailFrame(error.stack),
				})),
				errorLogs: event.logs
					.filter((log) => log.level === "error")
					.flatMap((log) => log.errorInfo ?? [])
					.filter((error) => error !== null)
					.map((error) => ({
						name: error.name,
						frame: safeTailFrame(error.stack),
					})),
				logLevels: event.logs.map((log) => log.level),
				authRejectionCodes,
			});
		}
	}
}
