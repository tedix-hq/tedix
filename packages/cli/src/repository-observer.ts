import { FLOW_EXIT_FAIL } from "./flow-context";
import { cyan, dim } from "./format-colors";
import { errorText } from "./format-trace-inspect";
import {
	readGatewayProjection,
	rowsFrom,
	type GatewayProjectionClient,
} from "./gateway-projection";
import { looksLikeUuid } from "./shared";

export interface ObserverContext {
	client: GatewayProjectionClient;
	color: { enabled: boolean };
	json: boolean;
	project?: string;
	paths?: string[];
}

export function observerUsage(): string {
	return [
		"tedix observer — see repository observations and send a repair",
		"",
		"Verbs:",
		"  tedix observer pending --project <uuid> [--json]",
		"        Observations awaiting diagnosis, with deadline and Work Item.",
		"  tedix observer configure --project <uuid> '<json>' [--json]",
		"        Set the project's advisory commit and Ship observer.",
		"  tedix observer repair <observation> <lesson> [--path <file>]... [--json]",
		"        Ask for one configured safe source repair; prints the run id.",
	].join("\n");
}

function requireUuid(value: string | undefined, label: string): string {
	if (!value || !looksLikeUuid(value)) {
		throw new Error(`${label} must be a uuid`);
	}
	return value;
}

async function call(
	ctx: ObserverContext,
	tool: string,
	input: Record<string, unknown>,
): Promise<unknown> {
	return readGatewayProjection(ctx.client, `analytics.${tool}`, input);
}

async function pending(ctx: ObserverContext): Promise<number> {
	const projectId = requireUuid(ctx.project, "--project");
	const value = await call(ctx, "list_repository_observations", { projectId });
	if (ctx.json) {
		console.log(JSON.stringify(value));
		return 0;
	}
	const rows = rowsFrom(value, "data");
	if (rows.length === 0) {
		console.log(dim("no pending observations", ctx.color));
		return 0;
	}
	for (const row of rows) {
		console.log(
			`${cyan(String(row.observationId), ctx.color)} work ${String(row.workItemId)} deadline ${String(row.deadline ?? "none")}`,
		);
		if (row.summary) console.log(`  ${String(row.summary)}`);
	}
	return 0;
}

async function configure(
	ctx: ObserverContext,
	rawConfig: string | undefined,
): Promise<number> {
	const projectId = requireUuid(ctx.project, "--project");
	if (!rawConfig) throw new Error("configure needs a '<json>' config");
	let config: unknown;
	try {
		config = JSON.parse(rawConfig);
	} catch {
		throw new Error("configure config is not valid JSON");
	}
	const value = await call(ctx, "configure_repository_observer", {
		projectId,
		config,
	});
	console.log(ctx.json ? JSON.stringify(value) : `configured ${projectId}`);
	return 0;
}

async function repair(
	ctx: ObserverContext,
	observation: string | undefined,
	lesson: string | undefined,
): Promise<number> {
	const value = await call(ctx, "dispatch_repository_repair", {
		observationId: requireUuid(observation, "observation"),
		lessonId: requireUuid(lesson, "lesson"),
		paths: ctx.paths ?? [],
	});
	if (ctx.json) {
		console.log(JSON.stringify(value));
		return 0;
	}
	const result = (value ?? {}) as Record<string, unknown>;
	console.log(`run ${String(result.runId)} (${String(result.status)})`);
	return 0;
}

export async function runObserverCommand(
	args: string[],
	ctx: ObserverContext,
): Promise<number> {
	const [verb = "", ...rest] = args;
	try {
		switch (verb) {
			case "":
			case "help":
				console.log(observerUsage());
				return 0;
			case "pending":
				return await pending(ctx);
			case "configure":
				return await configure(ctx, rest[0]);
			case "repair":
				return await repair(ctx, rest[0], rest[1]);
			default:
				throw new Error(
					`unknown observer verb "${verb}" — expected pending, configure or repair`,
				);
		}
	} catch (error) {
		console.error(errorText(error));
		return FLOW_EXIT_FAIL;
	}
}
