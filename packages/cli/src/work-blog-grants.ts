import { green, yellow } from "./format-colors";
import { postComment } from "./work-collaboration";
import { oauthHarnessGuard, resolveAgentSession } from "./work-identity";
import { resolveWorkItemId } from "./work-list-queries";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
import type { WorkContext } from "./work";

export async function workAuthorizeBlog(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work authorize-blog requires a work item id");
	if (ctx.work.as) {
		throw new Error(
			"work authorize-blog requires an owner/admin user principal; remove --as and use an authenticated user login",
		);
	}
	const identityError = oauthHarnessGuard(ctx);
	if (identityError) {
		return fail(
			ctx,
			identityError,
			`Could not authorize blog publishing on ${id}: ${identityError.message}`,
		);
	}
	const campaignKey = ctx.work.campaign?.trim();
	const validUntil = ctx.work.validUntil?.trim();
	const contentIds = [
		...new Set(
			(ctx.work.contentIds ?? "")
				.split(",")
				.map((contentId) => contentId.trim())
				.filter(Boolean),
		),
	];
	if (!campaignKey || contentIds.length === 0 || !validUntil) {
		throw new Error(
			"work authorize-blog requires --campaign, --content-ids, and --valid-until",
		);
	}
	id = await resolveWorkItemId(ctx, id);
	if (ctx.work.operatorOverride) {
		const session = resolveAgentSession(ctx.work.session);
		const override = await postComment(
			ctx,
			id,
			`Owner/admin credential override: blog authorization from ${session?.session ?? "an unidentified harness session"} using ${ctx.authSource ?? "an unknown credential source"}.`,
		);
		if (override.error) {
			return fail(
				ctx,
				override.error,
				`Could not audit the operator override for ${id}: ${override.error.message}`,
			);
		}
	}
	const call = await boardCall(
		ctx,
		"work.authorize_owned_channel",
		{
			id,
			campaignKey,
			contentIds,
			validUntil,
		},
		`Authorize bounded blog publishing for campaign ${campaignKey} on ${id}`,
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not authorize blog campaign on ${id}: ${call.error.message}`,
		);
	}
	return ok(ctx, call.value, () =>
		console.log(
			`${green("Authorized", ctx.color)} ${contentIds.length} blog draft${contentIds.length === 1 ? "" : "s"} for campaign ${campaignKey} on ${id} until ${validUntil}.`,
		),
	);
}

export async function workRevokeBlog(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work revoke-blog requires a work item id");
	if (ctx.work.as) {
		throw new Error(
			"work revoke-blog requires an owner/admin user principal; remove --as and use an authenticated user login",
		);
	}
	const identityError = oauthHarnessGuard(ctx);
	if (identityError) {
		return fail(
			ctx,
			identityError,
			`Could not revoke blog publishing on ${id}: ${identityError.message}`,
		);
	}
	const campaignKey = ctx.work.campaign?.trim();
	const reason = ctx.work.reason?.trim();
	if (!campaignKey || !reason) {
		throw new Error("work revoke-blog requires --campaign and --reason");
	}
	id = await resolveWorkItemId(ctx, id);
	if (ctx.work.operatorOverride) {
		const session = resolveAgentSession(ctx.work.session);
		const override = await postComment(
			ctx,
			id,
			`Owner/admin credential override: blog authorization revocation from ${session?.session ?? "an unidentified harness session"} using ${ctx.authSource ?? "an unknown credential source"}.`,
		);
		if (override.error) {
			return fail(
				ctx,
				override.error,
				`Could not audit the operator override for ${id}: ${override.error.message}`,
			);
		}
	}
	const call = await boardCall(
		ctx,
		"work.revoke_owned_channel",
		{
			id,
			campaignKey,
			reason,
		},
		`Revoke blog publishing for campaign ${campaignKey} on ${id}: ${reason}`,
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not revoke blog campaign on ${id}: ${call.error.message}`,
		);
	}
	return ok(ctx, call.value, () =>
		console.log(
			`${yellow("Revoked", ctx.color)} blog campaign ${campaignKey} on ${id}.`,
		),
	);
}
