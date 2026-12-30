import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { canManageBrowserEgress } from "@tedix/api-contract/schemas/tedi-browser-policy";
import { upsertTediInferencePolicy } from "@tedix/db/queries/billing/inference-policies";
import {
	getRuntimeProfileById,
	getSystemDefaultRuntimeProfile,
} from "@tedix/db/queries/control-plane/definitions";
import { rebindTediControlPlaneRevision } from "@tedix/db/queries/control-plane/revisions";
import { upsertTediSecret } from "@tedix/db/queries/tedi-secrets";
import { updateTedi } from "@tedix/db/queries/tedis";
import { invalidateKernelContextCache } from "../../../kernel/context-cache";
import { encryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { invalidateConfig } from "@tedix/provisioning";
import {
	isTediCapabilityDowngrade,
	resolveTediAihClientScopesForApp,
} from "../../../lib/tedi-aih-scopes";
import { runTediMcpAccessBatchOnTargets } from "../../../services/tedi-mcp-access";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { agentUnreachableCapabilityFieldsTouched } from "./capability-fields";
import {
	AUTHZ,
	authedTedisOs,
	createError,
	ErrorCodes,
	getProvisioningConfig,
	requireTediAccess,
	toTediDto,
} from "./helpers";
import { requireOrgId } from "../../org-scope";
import { materializeManagedAppAssignments } from "./identity-provisioning";
import {
	TELEGRAM_SECRET_NAME,
	withoutTelegramToken,
} from "@tedix/db/utils/telegram-secret";

export const updateTediProcedure = authedTedisOs.update
	.use(AUTHZ.tedisAppsWrite)
	.handler(async ({ input, context }) => {
		const { tediId, ...data } = input;
		const existingTedi = await requireTediAccess(context, tediId);

		// Elevated scopes do not bypass the capability-field identity check.
		const touchedCapabilityFields = agentUnreachableCapabilityFieldsTouched(
			context.authType,
			data,
		);
		if (touchedCapabilityFields.length > 0) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Capability/policy field(s) [${touchedCapabilityFields.join(", ")}] require a human operator or an operator-issued API key — no other caller identity, including an agent-authenticated tedi, an M2M client, or an internal service binding, can durably change a capability tier, even its own or another tedi's, regardless of its own granted scopes.`,
			);
		}

		if (
			data.toolPolicy !== undefined &&
			JSON.stringify(data.toolPolicy?.browserEgress ?? null) !==
				JSON.stringify(existingTedi.toolPolicy?.browserEgress ?? null) &&
			!canManageBrowserEgress(context.authType, context.userRole)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only organization admins can change browser egress",
			);
		}

		// Who can use the tedi is the owner's call, or an organization admin's.
		// Only a signed-in person may change it; a personal tedi needs an owner.
		if (data.scope !== undefined && data.scope !== existingTedi.scope) {
			const isOwner =
				!!existingTedi.ownerUserId &&
				context.user?.sub === existingTedi.ownerUserId;
			const isAdmin =
				context.userRole === "owner" || context.userRole === "admin";
			if (context.authType !== "user" || !(isOwner || isAdmin)) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the tedi's owner or an organization admin can change who can use it",
				);
			}
			if (data.scope === "personal" && !existingTedi.ownerUserId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"A tedi without an owner cannot be made personal",
				);
			}
		}

		// Serialize JSON fields for D1 storage
		const updateData: Record<string, unknown> = {};
		if (data.scope !== undefined) updateData.scope = data.scope;
		let runtimeProfileRebind: string | undefined;
		if (data.name !== undefined) updateData.name = data.name;
		if (data.displayName !== undefined)
			updateData.displayName = data.displayName;
		if (data.externalRef !== undefined)
			updateData.externalRef = data.externalRef;
		if (data.tags !== undefined) {
			updateData.tags = data.tags ?? null;
		}
		if (data.personality !== undefined)
			updateData.personality = data.personality;
		if (data.avatar !== undefined) updateData.avatar = data.avatar;
		if (data.timezone !== undefined) updateData.timezone = data.timezone;
		if (data.language !== undefined) updateData.language = data.language;
		if (data.status !== undefined) updateData.status = data.status;
		if (data.billingState !== undefined)
			updateData.billingState = data.billingState;
		if (data.workerName !== undefined) updateData.workerName = data.workerName;
		if (data.r2BucketName !== undefined)
			updateData.r2BucketName = data.r2BucketName;
		if (data.toolPolicy !== undefined) updateData.toolPolicy = data.toolPolicy;
		if (data.selfImprovementPolicy !== undefined)
			updateData.selfImprovementPolicy = data.selfImprovementPolicy;
		if (data.budgets !== undefined) updateData.budgets = data.budgets;
		if (data.quietHours !== undefined) updateData.quietHours = data.quietHours;
		if (data.channels !== undefined) {
			const channelsObj = data.channels;
			const telegram = channelsObj?.telegram;
			const token = telegram?.botToken;
			const masterKey = context.env.SECRETS_MASTER_KEY;
			if (
				telegram &&
				typeof token === "string" &&
				token &&
				!token.includes("…")
			) {
				if (!masterKey)
					throw createError(
						ErrorCodes.INTERNAL_SERVER_ERROR,
						"Secrets encryption not configured. SECRETS_MASTER_KEY is missing.",
					);
				await upsertTediSecret(
					context.db,
					tediId,
					TELEGRAM_SECRET_NAME,
					await encryptTediSecret(masterKey, tediId, token),
					null,
					null,
				);
			}
			updateData.channels = telegram
				? { ...channelsObj, telegram: withoutTelegramToken(telegram) }
				: channelsObj;
		}
		if (data.installedSkills !== undefined)
			updateData.installedSkills = data.installedSkills;
		if (data.installedPlugins !== undefined)
			updateData.installedPlugins = data.installedPlugins;
		if (data.runtimeOverrides !== undefined)
			updateData.runtimeOverrides = data.runtimeOverrides ?? null;
		if (data.runtimeProfileId !== undefined) {
			// `null` resets to the system default; otherwise the profile must be a
			// system profile or one owned by this tedi's org (no cross-org binding).
			if (data.runtimeProfileId !== null) {
				const profile = await getRuntimeProfileById(
					context.db,
					data.runtimeProfileId,
				);
				if (
					!profile ||
					(profile.scope !== "system" &&
						profile.organizationId !== existingTedi.organizationId)
				) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`runtimeProfileId ${data.runtimeProfileId} is not a system profile or a runtime profile owned by this tedi's organization`,
					);
				}
			}
			runtimeProfileRebind =
				data.runtimeProfileId ??
				(await getSystemDefaultRuntimeProfile(context.db))?.id;
		}
		if (data.repoConfig !== undefined)
			updateData.repoConfig = data.repoConfig ?? null;
		if (data.mcpCapabilityProfile !== undefined)
			updateData.mcpCapabilityProfile = data.mcpCapabilityProfile;
		// NOTE: runtimeVersion is not stored on tedis — target version is set on
		// runtime_profiles, observed version flows via runtime_snapshots.

		const { actorId, actorType } = auditActor(context);
		if (
			runtimeProfileRebind !== undefined &&
			runtimeProfileRebind !== existingTedi.runtimeProfileId
		) {
			const rebound = await rebindTediControlPlaneRevision(context.db, {
				organizationId: existingTedi.organizationId,
				tediId,
				kind: "runtime_profile",
				expectedRevisionId: existingTedi.runtimeProfileId,
				revisionId: runtimeProfileRebind,
				changedBy: actorId,
				changeReason: "Tedi configuration update",
			});
			if (!rebound) {
				throw createError(
					ErrorCodes.CONFLICT,
					"The tedi runtime profile pin changed concurrently",
				);
			}
		}

		const tedi = await updateTedi(context.db, tediId, updateData);
		if (tedi)
			invalidateKernelContextCache(
				context,
				tedi.organizationId,
				"tedi.updated",
			);

		if (!tedi) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to update tedi",
			);
		}

		// AI Gateway admission reads billing_inference_policies, not the tedi
		// configuration JSON. Keep an explicit per-tedi gateway policy authoritative
		// on the same operator mutation so displayed and enforced ceilings agree.
		if (data.budgets?.aiGatewayPolicy !== undefined) {
			await upsertTediInferencePolicy(context.db, {
				organizationId: existingTedi.organizationId,
				tediId,
				policy: data.budgets.aiGatewayPolicy,
			});
		}

		console.log(`[Tedis] Updated tedi: ${tedi.name} (${tediId})`);

		// Emit audit event for config change
		await emitAuditEvent(context.db, {
			organizationId: requireOrgId(context),
			actorId,
			actorType,
			action: "tedi.config_change",
			resourceType: "tedi",
			resourceId: tediId,
			metadata: {
				fields: Object.keys(data),
				...(data.status === undefined ? {} : { status: data.status }),
			},
		}).catch((err) => {
			console.error(
				"[Tedis] Failed to emit audit event for tedi.config_change",
				{ exception: safeExceptionTopology(err) },
			);
		});

		const provConfig = getProvisioningConfig(tedi, context.env);
		if (provConfig && data.personality === undefined) {
			const p = invalidateConfig(provConfig).catch(() => {});
			if (context.waitUntil) context.waitUntil(p);
		}

		// Tags can change the managed assignment role. An explicit profile
		// write also retries a previous sync, even when the saved value matches.
		const nextTags = new Set(tedi.tags ?? []);
		const removedTag = (existingTedi.tags ?? []).some(
			(tag) => !nextTags.has(tag),
		);
		const tagsChanged =
			data.tags !== undefined &&
			(removedTag || nextTags.size !== (existingTedi.tags ?? []).length);
		if (data.mcpCapabilityProfile !== undefined || tagsChanged) {
			const isDowngrade =
				removedTag ||
				isTediCapabilityDowngrade(
					existingTedi.mcpCapabilityProfile,
					tedi.mcpCapabilityProfile,
				);
			try {
				const apps = await materializeManagedAppAssignments(context, tedi);
				if (data.mcpCapabilityProfile !== undefined) {
					// Existing gateway assignments can be manual. Read the actual
					// role and repair only this tedi's assigned gateway clients.
					const gateways = apps.filter((app) => app.slug.endsWith("-unified"));
					const result = await runTediMcpAccessBatchOnTargets({
						db: context.db,
						env: context.env,
						orgId: tedi.organizationId,
						tedis: [tedi],
						apps: gateways,
						input: { tediId, includeValid: true, includeNonAih: true },
						repairInvalid: true,
						createdBy: context.user?.sub,
					});
					const admin = tedi.mcpCapabilityProfile === "org_admin";
					if (result.failed || (admin && !result.items.length)) {
						throw new Error("Unified gateway access unavailable");
					}
					for (const item of result.items) {
						if (!("validation" in item))
							throw new Error("Gateway check failed");
						const check = item.afterValidation ?? item.validation;
						if (check.status !== "valid")
							throw new Error("Gateway sync incomplete");
						if (!admin) continue;
						// Validation compares against server-approved scopes. A narrow
						// approval can still omit permissions required by the profile.
						const app = gateways.find(
							(gateway) => gateway.id === item.assignment.appId,
						);
						if (
							!app ||
							check.role !== "operator" ||
							resolveTediAihClientScopesForApp({
								app,
								tedi,
								role: check.role,
							}).some((scope) => !check.clientScopes.includes(scope))
						) {
							throw new Error("Gateway lacks organization admin permissions");
						}
					}
				}
			} catch (err) {
				console.error("[Tedis] Permission sync failed", {
					tediId,
					exception: safeExceptionTopology(err),
				});
				const warning = isDowngrade
					? "Failed while propagating the reduced scopes. Previous permissions may still be active."
					: "New permissions may be unavailable.";
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					`Tedi settings were saved, but permission sync is incomplete. ${warning} Check this tedi's unified gateway assignment and retry the profile update. If needed, run tediAppAssignments.repairMcpAccessBatch with tediId ${tediId}, the gateway appSlug and dryRun false, then validateMcpAccessBatch with the same filters.`,
				);
			}
		}

		if (data.personality !== undefined) {
			// Await the file-history write before acknowledging an owner rule change.
			if (
				!provConfig ||
				!(await invalidateConfig(provConfig, undefined, {
					syncPersonality: true,
				}))
			) {
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Personality was saved, but its instruction files could not be updated. Retry the personality update before relying on the new rules.",
				);
			}
		}

		return toTediDto(tedi, { env: context.env });
	});
