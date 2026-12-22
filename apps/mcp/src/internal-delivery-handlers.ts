import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { deliverDueEventWebhooks } from "./event-webhooks";
import { SERVICE_CALLS_ONLY } from "./internal-route-errors";
import { settleFlowWatchTask } from "./mcp/flow-watch-task";

// skill-runtime reports a flow.watch run's terminal state here.
export async function handleFlowWatchFinished(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	if (!isServiceBinding(request.headers))
		return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
	const body = await request.json().catch(() => null);
	return Response.json({
		ok: true,
		settled: await settleFlowWatchTask(env, body),
	});
}

// The API's two-minute cron drives SEP-3415 webhook delivery here.
export async function handleEventDelivery(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	if (!isServiceBinding(request.headers))
		return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
	return Response.json({
		ok: true,
		...(await deliverDueEventWebhooks(env)),
	});
}
