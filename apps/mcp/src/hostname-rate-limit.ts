import {
	checkMcpRequestRateLimit,
	mcpRateLimitResponse,
} from "./middleware/rate-limit";
import { recordMcpAccessDenial } from "./mcp/security-decision";
import type { ResolvedApp } from "./resolution-types";

export async function enforceHostnameRateLimit({
	request,
	resolvedApp,
	env,
	ctx,
	clientIp,
}: {
	request: Request;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	clientIp: string;
}): Promise<Response | null> {
	const rateLimit = await checkMcpRequestRateLimit(
		env,
		resolvedApp.app.id,
		request.headers,
		clientIp,
	);
	if (!rateLimit.allowed) {
		await recordMcpAccessDenial({
			request,
			resolvedApp,
			env,
			ctx,
			reason: "rate_limited",
			httpStatus: 429,
		});
		return mcpRateLimitResponse(rateLimit);
	}
	return null;
}
