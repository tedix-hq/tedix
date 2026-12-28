import * as z from "zod";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { PaginationMetaSchema } from "@tedix/api-contract/schemas/common";
import {
	MemberRoleSchema,
	MemberSchema,
} from "@tedix/api-contract/schemas/organization";
import { OrganizationPermissionSchema } from "@tedix/api-contract/schemas/user-settings";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import { errorText } from "./format-trace-inspect";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";
import { callConfiguredNativeTool } from "./work-native";
import type { NativeToolContext } from "./work";

const MEMBERS_SCOPE = "mcp:settings";

export function membersUsage(): string {
	return `tedix members list [--limit <1-100>] [--offset <n>] [--json]
tedix members get <member-id> [--json]
tedix members roles [--json]
tedix members scopes [--json]
tedix members permissions [--json]

Read-only view of who belongs to the organization and what each role and MCP scope allows.
list shows each member's role, status and email; get shows one member in full.
roles lists the assignable roles with the permissions each grants.
scopes lists the MCP capability scopes and which are reserved for administration.
permissions lists the permissions an admin can add to a member, with label, group and description.
All five need organization admin access (${MEMBERS_SCOPE}); a login without it is refused.`;
}

export interface MembersCommandContext extends NativeToolContext {
	json: boolean;
	positionals: string[];
	limit?: number;
	offset?: string;
}

export function membersPaginationError({
	positionals,
	limit,
	offset,
}: Pick<MembersCommandContext, "positionals" | "limit" | "offset">):
	| string
	| undefined {
	const verb = positionals[0] ?? "list";
	if (
		offset !== undefined &&
		(verb !== "list" ||
			!/^\d+$/.test(offset) ||
			!Number.isSafeInteger(Number(offset)))
	)
		return "--offset must be a whole number, used with list";
	if (limit !== undefined) {
		if (verb !== "list") return "--limit is only used with list";
		if (!Number.isInteger(limit) || limit < 1 || limit > 100)
			return "--limit must be 1 to 100";
	}
}

const MemberListSchema = z.object({
	data: z.array(MemberSchema),
	pagination: PaginationMetaSchema,
});
const MemberDetailSchema = z.object({ data: MemberSchema });
const RoleListSchema = z.object({
	data: z.array(
		z.object({
			role: MemberRoleSchema,
			label: z.string(),
			description: z.string(),
			responsibility: z.string(),
			permissions: z.array(OrganizationPermissionSchema),
		}),
	),
});
const PermissionListSchema = z.object({
	data: z.array(
		z.object({
			permission: OrganizationPermissionSchema,
			label: z.string(),
			description: z.string(),
			group: z.string(),
		}),
	),
});
const ScopeListSchema = z.object({
	data: z.array(
		z.object({
			scope: z.string(),
			label: z.string(),
			description: z.string(),
			humanOnly: z.boolean(),
		}),
	),
});

async function call<T>(
	ctx: NativeToolContext,
	tool: string,
	input: Record<string, unknown>,
	schema: z.ZodType<T>,
): Promise<T> {
	const raw = await callConfiguredNativeTool(
		ctx,
		`organizations.${tool}`,
		input,
		{
			withOrganization: true,
		},
	);
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return parseServerResponse(
		schema,
		normalized.value,
		`The members.${tool} response`,
	);
}

function isScopeDenied(error: unknown): boolean {
	if (isRecord(error) && (error.status === 401 || error.status === 403))
		return true;
	if (isRecord(error) && error.code === "FORBIDDEN") return true;
	return /is not authorized for this login|this login (is missing|does not grant)/.test(
		errorText(error),
	);
}

function scopeDeniedMessage(
	ctx: NativeToolContext,
	action: string,
	error: unknown,
): string {
	const detail = errorText(error);
	const needed = /needs ([^;]+);/.exec(detail)?.[1] ?? MEMBERS_SCOPE;
	return `Permission denied: ${action} needs ${needed}, which this login does not have. Ask an organization admin to run it, or sign in with an admin login: tedix login --workspace ${ctx.workspace}\nDetail: ${detail}`;
}

const clean = (value: string | null | undefined) =>
	stripControlChars(value ?? "");

function memberLine(member: z.infer<typeof MemberSchema>): string {
	const name = clean(member.name);
	return `${member.id}  ${member.role}  ${member.status ?? "unknown"}  ${member.kind ?? "human"}  ${clean(member.email)}${name ? `  ${name}` : ""}`;
}

export async function runMembersCommand(
	ctx: MembersCommandContext,
): Promise<number> {
	const args = [...ctx.positionals];
	const verb = args.shift() ?? "list";
	const id = verb === "get" ? args.shift() : undefined;
	const action = `tedix members ${verb}`;
	try {
		if (
			!["list", "get", "roles", "scopes", "permissions"].includes(verb) ||
			args.length ||
			(verb === "get" && !id)
		)
			throw new Error(membersUsage());
		if (id && !z.uuid().safeParse(id).success)
			throw new Error(`"${id}" is not a member ID (a UUID)`);
		const offset = ctx.offset === undefined ? undefined : Number(ctx.offset);

		if (verb === "list") {
			const page = await call(
				ctx,
				"list_members",
				{
					...(ctx.limit !== undefined ? { limit: ctx.limit } : {}),
					...(offset !== undefined ? { offset } : {}),
				},
				MemberListSchema,
			);
			if (ctx.json) console.log(JSON.stringify(page, null, 2));
			else {
				console.log(
					`${page.data.length} of ${page.pagination.total} members${page.pagination.hasMore ? " (more available; use --offset)" : ""}`,
				);
				for (const member of page.data) console.log(memberLine(member));
			}
			return 0;
		}
		if (verb === "get") {
			const result = await call(
				ctx,
				"get_member",
				{ memberId: id },
				MemberDetailSchema,
			);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else {
				const member = result.data;
				console.log(memberLine(member));
				console.log(
					`  permissions added to role: ${member.customPermissions?.join(", ") || "none"}`,
				);
				console.log(`  last active: ${member.lastActiveAt ?? "not recorded"}`);
			}
			return 0;
		}
		if (verb === "roles") {
			const result = await call(ctx, "list_roles", {}, RoleListSchema);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else
				for (const role of result.data) {
					console.log(`${role.role}  ${clean(role.label)}`);
					console.log(`  ${clean(role.description)}`);
					console.log(`  permissions: ${role.permissions.join(", ")}`);
				}
			return 0;
		}
		if (verb === "permissions") {
			const result = await call(
				ctx,
				"list_permissions",
				{},
				PermissionListSchema,
			);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else
				for (const entry of result.data) {
					console.log(
						`${entry.permission}  ${clean(entry.label)}  (${clean(entry.group)})`,
					);
					console.log(`  ${clean(entry.description)}`);
				}
			return 0;
		}
		const result = await call(
			ctx,
			"list_capability_scopes",
			{},
			ScopeListSchema,
		);
		if (ctx.json) console.log(JSON.stringify(result, null, 2));
		else
			for (const scope of result.data) {
				console.log(
					`${scope.scope}  ${clean(scope.label)}${scope.humanOnly ? "  (admin only)" : ""}`,
				);
				console.log(`  ${clean(scope.description)}`);
			}
		return 0;
	} catch (error) {
		console.error(
			isScopeDenied(error)
				? scopeDeniedMessage(ctx, action, error)
				: errorText(error),
		);
		return 2;
	}
}
