import {
	DOCS_TOOL_SCOPES,
	type DocsToolName,
} from "@tedix/api-contract/contracts/docs-tool-scopes";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import type * as z from "zod";
import { getSiteById } from "./registry";
import type { AppBindings, DocsActor, DocsSite } from "./types";

// MCP SDK's overload union still cannot infer Zod v4 schemas.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const schema = (value: z.ZodType): any => value;

export interface DocsToolContext {
	env: AppBindings;
	orgSlug: string;
	platformAdmin: boolean;
	scopes: string[];
	actor: DocsActor;
	providerAuthorization: string | null;
}

export function result(value: unknown, meta?: Record<string, unknown>) {
	return {
		content: [
			{
				type: "text" as const,
				text: JSON.stringify(value, null, 2),
			},
		],
		structuredContent: value as Record<string, unknown>,
		...(meta ? { _meta: meta } : {}),
	};
}

export function errorResult(error: unknown) {
	return {
		content: [
			{
				type: "text" as const,
				text: error instanceof Error ? error.message : String(error),
			},
		],
		isError: true as const,
	};
}

export function requireToolScope(
	ctx: DocsToolContext,
	tool: DocsToolName,
): void {
	const required = DOCS_TOOL_SCOPES[tool];
	if (!hasScope(ctx.scopes, required)) {
		throw new Error(`insufficient_scope: "${tool}" requires ${required}`);
	}
}

export async function runTool(
	ctx: DocsToolContext,
	tool: DocsToolName,
	operation: () => Promise<unknown>,
) {
	try {
		requireToolScope(ctx, tool);
		return result(await operation());
	} catch (error) {
		return errorResult(error);
	}
}

function assertOwned(site: DocsSite | null, orgSlug: string): DocsSite {
	if (!site || site.orgSlug !== orgSlug) {
		throw new Error("Documentation site not found");
	}
	return site;
}

export async function ownedSite(
	ctx: DocsToolContext,
	siteId: string,
): Promise<DocsSite> {
	return assertOwned(await getSiteById(ctx.env, siteId), ctx.orgSlug);
}
