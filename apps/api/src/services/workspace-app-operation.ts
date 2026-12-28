import { call } from "@orpc/server";
import {
	type AppOperations,
	WorkspaceListAppOperationsSchema,
	WorkspaceRunAppOperationSchema,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import { workspaceSenderContext } from "./workspace-sender-context";

/**
 * The sender's own context for the app runtime procedures, which still derive
 * and enforce workspace access, app grants and the run receipt themselves.
 */
async function senderContext(
	env: CloudflareEnv,
	request: { organizationId: string; userId: string; turnId: string },
) {
	const context = await workspaceSenderContext(
		env,
		request,
		"workspace-app-operation",
	);
	const { createOsAppRuntimeRouter } =
		await import("../rpc/routers/os-app-runtime");
	return { context, router: createOsAppRuntimeRouter() };
}

/** The steps an app declares, read as the person who sent the turn. */
export async function listWorkspaceAppOperations(
	env: CloudflareEnv,
	input: unknown,
): Promise<AppOperations> {
	const request = WorkspaceListAppOperationsSchema.parse(input);
	const { context, router } = await senderContext(env, request);
	const result = await call(
		router.listOperations,
		{ workspaceId: request.workspaceId, gadgetId: request.appId },
		{ context },
	);
	return { appId: request.appId, ...result };
}

/** Runs one declared step as the person who sent the turn. */
export async function runWorkspaceAppOperation(
	env: CloudflareEnv,
	input: unknown,
) {
	const request = WorkspaceRunAppOperationSchema.parse(input);
	const { context, router } = await senderContext(env, request);
	const scope = { workspaceId: request.workspaceId, gadgetId: request.appId };
	const opened = await call(router.open, scope, { context });
	return call(
		router.invokeOperation,
		{
			...scope,
			session: opened.session,
			name: request.name,
			input: request.input,
		},
		{ context },
	);
}
