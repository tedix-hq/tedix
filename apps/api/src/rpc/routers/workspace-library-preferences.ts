import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	type OsWorkspacePreference,
	OsWorkspacePreferenceSchema,
} from "@tedix/api-contract/schemas/os-workspaces";
import {
	getUserConfig,
	listUserConfigs,
	upsertUserConfig,
} from "@tedix/db/queries/user-configs";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { queryDb, readOs, requireWorkspace } from "./workspace-library-guards";

export const preferenceNamespace = (organizationId: string) =>
	`tedix-os-workspaces:${organizationId}`;

export function requirePersonalUser(context: BaseContext): string {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.externalAgentPrincipalId ||
		context.tediId
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Workspace favorites and recency require a human user session",
		);
	}
	return context.user.sub;
}

function mapPreference(input: {
	key: string;
	value: Record<string, JsonValue>;
	updatedAt: string | null;
}): OsWorkspacePreference | null {
	const parsed = OsWorkspacePreferenceSchema.safeParse({
		workspaceId: input.key,
		favorite:
			typeof input.value.favorite === "boolean" ? input.value.favorite : false,
		lastOpenedAt:
			typeof input.value.lastOpenedAt === "string"
				? input.value.lastOpenedAt
				: null,
		updatedAt: input.updatedAt,
	});
	return parsed.success ? parsed.data : null;
}

async function readPreference(
	context: BaseContext,
	workspace: Pick<OsWorkspaceRow, "id" | "organizationId">,
) {
	const row = await getUserConfig(queryDb(context), {
		userId: requirePersonalUser(context),
		namespace: preferenceNamespace(workspace.organizationId),
		key: workspace.id,
	});
	return row ? mapPreference(row) : null;
}

async function writePreference(
	context: BaseContext,
	workspace: Pick<OsWorkspaceRow, "id" | "organizationId">,
	value: { favorite: boolean; lastOpenedAt: string | null },
) {
	const row = await upsertUserConfig(queryDb(context), {
		userId: requirePersonalUser(context),
		namespace: preferenceNamespace(workspace.organizationId),
		key: workspace.id,
		value,
	});
	const preference = mapPreference(row);
	if (!preference) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Saved workspace preference could not be read",
		);
	}
	return preference;
}

export const listPreferences = readOs.workspacePreferences.list.handler(
	async ({ context }) => {
		const organizationId = requireOrgId(context);
		const rows = await listUserConfigs(queryDb(context), {
			userId: requirePersonalUser(context),
			namespace: preferenceNamespace(organizationId),
			limit: 500,
		});
		return {
			items: rows.flatMap((row) => {
				const preference = mapPreference(row);
				return preference ? [preference] : [];
			}),
		};
	},
);

export const setFavorite = readOs.workspacePreferences.setFavorite.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const current = await readPreference(context, workspace);
		return {
			preference: await writePreference(context, workspace, {
				favorite: input.favorite,
				lastOpenedAt: current?.lastOpenedAt ?? null,
			}),
		};
	},
);

export const touch = readOs.workspacePreferences.touch.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const current = await readPreference(context, workspace);
		return {
			preference: await writePreference(context, workspace, {
				favorite: current?.favorite ?? false,
				lastOpenedAt: new Date().toISOString(),
			}),
		};
	},
);
