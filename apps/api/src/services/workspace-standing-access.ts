import { WorkspaceStandingActionSchema } from "@tedix/api-contract/schemas/workspace-available-connections";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { WorkspaceStandingDispatchSchema } from "@tedix/api-contract/schemas/workspace-connection-read";
import type { z } from "zod";
import { deriveHkdfHmacKey, hmacSha256 } from "@tedix/worker-kit/crypto";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import { getAppByIdWithToolsForOrganization } from "@tedix/db/queries/app-records";
import {
	findWorkspaceConnectionGrant,
	recordWorkspaceConnectionGrant,
} from "@tedix/db/queries/mcp-grants";
import {
	findWorkspaceConnectionTool,
	listWorkspaceStandingToolNames,
} from "@tedix/db/queries/tools/discovery";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { canonicalDigest } from "../lib/blueprint-digest";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import {
	resolveActingAccount,
	resolveWorkspaceDefaultAccount,
} from "./os-app-connection-account";

/** The account the next call on this resource would run on. */
export function resolveStandingAccount(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
) {
	return resource.connectionInstanceId
		? resolveActingAccount(context.db, null, resource)
		: resolveWorkspaceDefaultAccount(context, resource);
}

/** Whether a person's standing permission is in force on this resource's
 * current account, for one action or any. A run nobody is present for may use the
 * account only then. */
export async function hasWorkspaceStandingAccess(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
	toolName?: string,
) {
	if (
		resource.status !== "active" ||
		resource.connectionScope !== "tenant" ||
		resource.resourceType !== "account"
	)
		return false;
	const scope = {
		organizationId: resource.organizationId,
		workspaceId: resource.workspaceId,
		resourceId: resource.id,
		accountRevisionDigest: await canonicalDigest(
			await resolveStandingAccount(context, resource),
		),
	};
	const names = toolName
		? [toolName]
		: await listWorkspaceStandingToolNames(context.db, {
				organizationId: resource.organizationId,
				providerId: resource.providerId,
				connectionInstanceId: resource.connectionInstanceId,
			});
	for (const name of names) {
		const action = await readWorkspaceStandingAction(context, resource, name);
		if (
			action &&
			(await findWorkspaceConnectionGrant(context.db, scope, action))
		)
			return true;
	}
	return false;
}

export async function signWorkspaceStandingDispatch(
	masterKey: string | undefined,
	dispatch: Omit<z.infer<typeof WorkspaceStandingDispatchSchema>, "proof">,
) {
	if (!masterKey)
		throw new Error("Workspace connection signing is unavailable.");
	const key = await deriveHkdfHmacKey(
		masterKey,
		"tedix:workspace-connection-dispatch:v1",
	);
	const bytes = await hmacSha256(key, await canonicalDigest(dispatch));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}

export async function reviewWorkspaceStandingAccess(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
	reviewerId: string,
	input: { tools?: string[]; expectedReview?: string },
) {
	if (
		resource.status !== "active" ||
		resource.connectionScope !== "tenant" ||
		resource.resourceType !== "account" ||
		resource.providerAccess?.canWrite === false
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Select an active organization account that permits writes.",
		);

	const account = await resolveStandingAccount(context, resource);
	const scope = {
		organizationId: resource.organizationId,
		workspaceId: resource.workspaceId,
		resourceId: resource.id,
		accountRevisionDigest: await canonicalDigest(account),
	};
	const names =
		input.tools ??
		(await listWorkspaceStandingToolNames(context.db, {
			organizationId: scope.organizationId,
			providerId: resource.providerId,
			connectionInstanceId: resource.connectionInstanceId,
		}));
	const actions = [];
	for (const name of [...names].sort()) {
		const action = await readWorkspaceStandingAction(context, resource, name);
		if (action) {
			const { tool, label, toolRowId, definitionDigest } = action;
			actions.push({ tool, label, toolRowId, definitionDigest });
		} else if (input.tools) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A selected action is unavailable for standing approval.",
			);
		}
	}
	const review = await canonicalDigest({ scope, reviewerId, actions });
	if (input.expectedReview !== undefined && !input.tools)
		throw createError(ErrorCodes.BAD_REQUEST, "Select the actions to allow.");
	if (input.expectedReview !== undefined && input.expectedReview !== review)
		throw createError(
			ErrorCodes.CONFLICT,
			"The account or actions changed. Review them again.",
		);
	const active = await Promise.all(
		actions.map((action) =>
			findWorkspaceConnectionGrant(context.db, scope, action),
		),
	);
	const pending = actions.filter((_, index) => !active[index]);
	const grantId =
		input.expectedReview && pending.length
			? await recordWorkspaceConnectionGrant(
					context.db,
					scope,
					pending,
					reviewerId,
				)
			: undefined;
	return {
		account: resource.name,
		review,
		actions: actions.map(({ tool, label }, index) => {
			const id = active[index]?.id.split(":")[0] ?? grantId;
			return { tool, label, ...(id ? { grantId: id } : {}) };
		}),
		...(grantId ? { grantId } : {}),
	};
}

export async function readWorkspaceStandingAction(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
	name: string,
) {
	const route = await findWorkspaceConnectionTool(context.db, {
		organizationId: resource.organizationId,
		providerId: resource.providerId,
		connectionScope: "tenant",
		connectionInstanceId: resource.connectionInstanceId,
		toolName: name,
	});
	const surface =
		route &&
		(await getAppByIdWithToolsForOrganization(
			context.db,
			route.appId,
			resource.organizationId,
		));
	const tool =
		surface &&
		surface.tools.find((tool) => tool.toolId === name && tool.enabled);
	const config = tool && (tool.config as ToolConfig | null);
	const operation = WorkspaceStandingActionSchema.safeParse(
		config && config.workspaceStandingAction,
	);
	const permission = tool && declaredToolClass(tool);
	if (
		!surface ||
		surface.app.visibility === "disabled" ||
		!tool ||
		!config ||
		!operation.success ||
		config.connectionReadOnly !== false ||
		!["external", "mcp"].includes(config.transport ?? "") ||
		config.auth?.type !== "connection" ||
		config.auth.connectionId !== resource.providerId ||
		(config.auth.credentialScope ?? config.auth.scope ?? "tenant") !==
			"tenant" ||
		(config.auth.connectionInstanceId ?? null) !==
			resource.connectionInstanceId ||
		permission?.riskTier !== "bounded_write" ||
		permission.blastRadius !== "single_resource" ||
		permission.writeCapability !== "write" ||
		resolveToolAnnotations(tool)?.destructiveHint === true
	)
		return undefined;
	return {
		tool: name,
		label: operation.data.label,
		arguments: operation.data.arguments,
		config,
		toolRowId: tool.id,
		definitionDigest: await canonicalDigest({
			config,
			inputSchema: tool.inputSchema,
			permission,
			appId: surface.app.id,
		}),
	};
}
