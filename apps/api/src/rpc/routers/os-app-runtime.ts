import { appRuntimeBrowserFiles } from "@tedix/api-contract/utils/app-runtime-browser-files";
import { APP_RUNTIME_CLIENT_ENTRIES } from "@tedix/api-contract/schemas/os-app-runtime";
import { call as callProcedure } from "@orpc/server";
import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { openWorkspaceAsCollaborator } from "../../services/workspace-collaborator-open";
import { appReadMethods } from "../../services/os-app-runtime-code";
import { createError, ErrorCodes } from "../orpc";
import {
	reportClientErrors,
	clientErrorStatus,
	recordTail,
} from "./os-app-client-errors";
import {
	draft,
	readDraftRoom,
	submitDraftChange,
	mergeDraft,
	saveDraft,
	proposeEdit,
	acceptEdit,
} from "./os-app-drafts";
import {
	readOutput,
	listOperations,
	invokeOperation,
	call,
	capability,
} from "./os-app-operations";
import {
	load,
	openedSession,
	os,
	read,
	resolve,
} from "./os-app-runtime-shared";
import {
	listStorage,
	deleteStorage,
	revisions,
	restoreRevision,
	preview,
} from "./os-app-storage";
import {
	listTriggers,
	setTriggerEnabled,
	triggerWebhook,
} from "./os-app-triggers";

const open = read.open.handler(async ({ context, input }) => {
	const scope = await resolve(context, input);
	if (context.authType === "user") {
		const opened = await openWorkspaceAsCollaborator(context, {
			workspaceId: input.workspaceId,
			appId: input.gadgetId,
		});
		scope.role = opened.capability.role;
	}
	const code = await load(context, scope);
	const session = await mintWorkspaceAppSession(
		context.env.SECRETS_MASTER_KEY,
		{
			...scope,
			revision: code.revision,
			grants: code.grants,
			codeDigest: code.digest,
			config: code.config,
			compatibilityDate: code.compatibilityDate,
		},
		appReadMethods(code.manifest),
	);
	return {
		session: session.token,
		expiresAt: session.expiresAt,
		role: scope.role,
		revisionId: scope.revisionId,
	};
});

const client = read.client.handler(async ({ context, input }) => {
	const opened = await callProcedure(open, input, { context });
	const { code } = await openedSession(context, {
		...input,
		session: opened.session,
	});
	const entry = APP_RUNTIME_CLIENT_ENTRIES.find((name) =>
		Object.hasOwn(code.files, name),
	);
	const clientSource = entry === undefined ? undefined : code.files[entry];
	if (clientSource === undefined)
		throw createError(ErrorCodes.NOT_FOUND, "This app has no client code");
	return {
		...opened,
		client: clientSource,
		files: appRuntimeBrowserFiles(code.files),
		revision: code.revision,
		settings: code.config.settings ?? {},
		grants: code.grants,
		capabilities: code.manifest.capabilities,
	};
});

export function createOsAppRuntimeRouter() {
	return os.router({
		listTriggers,
		setTriggerEnabled,
		open,
		client,
		readOutput,
		reportClientErrors,
		clientErrorStatus,
		call,
		listOperations,
		invokeOperation,
		preview,
		triggerWebhook,
		draft,
		proposeEdit,
		acceptEdit,
		revisions,
		restoreRevision,
		listStorage,
		deleteStorage,
		saveDraft,
		readDraftRoom,
		submitDraftChange,
		mergeDraft,
		capability,
		recordTail,
	});
}

export const osAppRuntimeContractRouter = createOsAppRuntimeRouter();
