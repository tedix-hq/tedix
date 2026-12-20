import { readFileSync } from "node:fs";
import {
	routingPolicySchema,
	type RoutingPolicy,
} from "@tedix/api-contract/schemas/runner-routing";
import * as z from "zod";
import { defaultRoutingPolicy } from "./lane-routing-defaults";
import { migrateHostedCredits } from "./scheduler-startup-credits";

export function parseRoutingPolicy(raw: string): RoutingPolicy {
	return migrateHostedCredits(routingPolicySchema.parse(JSON.parse(raw)));
}

export function loadRoutingPolicy(path: string): {
	raw: string;
	policy: RoutingPolicy;
} {
	try {
		const raw = readFileSync(path, "utf8");
		return { raw, policy: parseRoutingPolicy(raw) };
	} catch (error) {
		const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
		const location = issue?.path.length ? `${issue.path.join(".")}: ` : "";
		const detail =
			issue?.message ??
			(error instanceof Error ? error.message : String(error));
		const message = `Routing file ${path} is not valid: ${location}${detail}`;
		throw new Error(message.replace(/[\r\n\u2028\u2029]+/g, " "), {
			cause: error,
		});
	}
}

export function readRoutingPolicy(path?: string): RoutingPolicy {
	return path
		? loadRoutingPolicy(path).policy
		: structuredClone(defaultRoutingPolicy);
}
