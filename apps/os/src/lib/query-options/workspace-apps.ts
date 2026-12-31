import { osApi } from "@/lib/api";
import {
	loadAppRuntimeCode,
	type AppRuntimeLoadedCode,
} from "@/lib/app-runtime-code-store";
import type { AppRuntimeCode } from "@tedix/api-contract/schemas/os-app-runtime";
import type {
	OsGadgetManifest,
	OsSidebarPage,
} from "@tedix/api-contract/schemas/os-gadgets";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

export const workAppsQueryOptions = (organizationOnly = true) =>
	osQuery.osWorkspaces.gadgets.workApps.queryOptions({
		input: {
			limit: 100,
			...(organizationOnly ? { organizationOnly: true } : {}),
		},
	});

export const installedAppQueryOptions = (
	entry: string,
	organizationOnly = false,
) =>
	osQuery.osWorkspaces.gadgets.workApps.queryOptions({
		input: {
			limit: 1,
			entry,
			...(organizationOnly ? { organizationOnly } : {}),
		},
	});

/**
 * The app an organization placed on one sidebar page, read on its own so
 * other Work apps can never push it past a list limit.
 */
export const sidebarAppQueryOptions = (page: OsSidebarPage) =>
	osQuery.osWorkspaces.gadgets.workApps.queryOptions({
		input: { limit: 1, sidebar: page },
	});

/** A single gadget document, the twin of `outputDetailQueryOptions`. */
export const canvasGadgetDetailQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osWorkspaces.gadgets.get.queryOptions({
		input: { workspaceId, gadgetId },
	});

/** Whether the app's current revision has saved browser errors, and since when. */
export const appClientErrorStatusQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osAppRuntime.clientErrorStatus.queryOptions({
		input: { workspaceId, gadgetId },
	});

/** Earlier versions of a runtime app, newest first. */
export const appRuntimeRevisionsQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osAppRuntime.revisions.queryOptions({
		input: { workspaceId, gadgetId, limit: 20 },
	});

/**
 * What an app saved, a page of 100 records at a time in key order. A prefix
 * narrows the list to keys that start with it, literally.
 */
export const appStateRecordsQueryOptions = (
	workspaceId: string,
	gadgetId: string,
	prefix?: string,
) =>
	osQuery.osGadgetState.list.infiniteOptions({
		input: (after: string | undefined) => ({
			workspaceId,
			gadgetId,
			limit: 100,
			...(prefix ? { prefix } : {}),
			...(after ? { after } : {}),
		}),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextAfter ?? undefined,
		retry: false,
	});

/**
 * What a runtime app's server.js saved with `ctx.storage.kv`, 100 records a
 * page in key order. Only the app's builders may read it.
 */
export const appServerStorageQueryOptions = (
	workspaceId: string,
	gadgetId: string,
	prefix?: string,
) =>
	osQuery.osAppRuntime.listStorage.infiniteOptions({
		input: (after: string | undefined) => ({
			workspaceId,
			gadgetId,
			limit: 100,
			...(prefix ? { prefix } : {}),
			...(after ? { after } : {}),
		}),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextAfter ?? undefined,
		retry: false,
	});

/** The operations a runtime app declares: effect, Output slot and input. */
export const appOperationsQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osAppRuntime.listOperations.queryOptions({
		input: { workspaceId, gadgetId },
		retry: false,
	});

/**
 * Open a workspace as the signed-in person for one app: the collaborator
 * graph recomputes the role and returns the capability the runtime consumes.
 */
export const workspaceOpenQueryOptions = (workspaceId: string, appId: string) =>
	osQuery.osCollaborators.open.queryOptions({ input: { workspaceId, appId } });

type AppCode<Code> = { code: Code | null; manifest?: OsGadgetManifest };

function hasLoadedCode(
	data: AppCode<AppRuntimeCode>,
): data is AppCode<AppRuntimeLoadedCode> {
	return data.code === null || data.code.files !== undefined;
}

/**
 * The source files of a runtime app's current or named revision. The files
 * are downloaded once per distinct content and reused across apps, tabs and
 * visits (`app-runtime-code-store.ts`); a named revision never changes, so it
 * is never read twice in one session.
 */
export const appRuntimeCodeQueryOptions = (
	workspaceId: string,
	gadgetId: string,
	revisionId?: string,
) => ({
	...osQuery.osWorkspaces.gadgets.getCode.queryOptions({
		input: { workspaceId, gadgetId, revisionId },
		...(revisionId ? { staleTime: Number.POSITIVE_INFINITY } : {}),
		// The loader below always fills in the files.
		select: (data) => {
			if (!hasLoadedCode(data)) throw new Error("The app's files are missing.");
			return data;
		},
	}),
	queryFn: (): Promise<AppCode<AppRuntimeCode>> =>
		loadAppRuntimeCode((knownFilesSha256) =>
			osApi.osWorkspaces.gadgets.getCode({
				workspaceId,
				gadgetId,
				revisionId,
				knownFilesSha256,
			}),
		),
});

export const gadgetExecutionsQueryOptions = (
	workspaceId: string,
	gadgetId: string,
	limit: number,
	options: Pick<
		ClientInput<typeof osApi.osWorkspaces.executions.list>,
		"callId" | "includeTraces" | "methods" | "status"
	> = {},
) =>
	osQuery.osWorkspaces.executions.list.queryOptions({
		input: {
			workspaceId,
			gadgetId,
			limit,
			...options,
		},
	});
