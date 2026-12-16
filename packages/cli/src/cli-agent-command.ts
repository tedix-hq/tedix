import { migrateExternalAgentStore } from "./external-agent-profile-slots";
import { resolveStoredLoginAuth } from "./auth-resolve";
import { readWorkspaceCredentials } from "./credential-store";
import {
	checkpointExternalAgentKnowledge,
	externalAgentNamesOrganization,
	externalAgentStatus,
	finishExternalAgentSession,
	listStaleExternalAgentKnowledgeSessions,
	renameExternalAgentPrincipal,
} from "./external-agent";
import {
	enrollExternalAgentPrincipal,
	externalAgentEnrollmentStatus,
	startExternalAgentSession,
} from "./external-agent-session-start";
import { RUNNER_CREDENTIAL_EXCHANGE_MS } from "./external-agent-session-exchange";
import { looksLikeUuid, type CliOptions } from "./shared";
import { resolveCliSelectors } from "./organization-target";

export async function runAgentCommand(options: CliOptions) {
	const [subcommand = "status", ...agentArgs] = (options.prompt ?? "status")
		.trim()
		.split(/\s+/);
	const { workspace, organization } = resolveCliSelectors(options);
	if (subcommand === "migrate-store") {
		const result = migrateExternalAgentStore();
		console.log(JSON.stringify(result, null, options.json ? 2 : undefined));
		return;
	}
	if (subcommand === "status") {
		const status = externalAgentStatus(workspace, organization);
		if (options.json) console.log(JSON.stringify(status, null, 2));
		else if (status.configured !== true) {
			console.log(
				`No external-agent principal is configured for workspace "${workspace}".`,
			);
		} else {
			console.log(`External agent: ${status.key} (${status.principalId})`);
			console.log(`  workspace: ${workspace}`);
			console.log(`  gateway: ${status.mcpUrl}`);
			console.log(
				`  current session: ${status.currentSession ? "started" : "not started"}`,
			);
			console.log(`  stored sessions: ${status.sessionCount}`);
			console.log("  credential: stored (redacted)");
		}
		return;
	}
	if (subcommand === "enroll") {
		const enrollment = externalAgentEnrollmentStatus(
			workspace,
			organization,
			options.agentHarness,
		);
		const resumeEnrollmentOnly =
			process.env.TEDIX_CLI_COMPONENT === "dispatcher";
		const ownerNeeded =
			!enrollment.configured ||
			Boolean(organization && !enrollment.namesOrganization);
		const { auth, loginError } = ownerNeeded
			? await resolveStoredLoginAuth(workspace)
			: { auth: null, loginError: undefined };
		const oauthTokens = await auth?.oauthProvider?.tokens();
		const bearer =
			auth?.headers.Authorization?.replace(/^Bearer /, "") ??
			oauthTokens?.access_token;
		const workspaceCredential = ownerNeeded
			? (readWorkspaceCredentials(workspace) ?? undefined)
			: undefined;
		if (ownerNeeded && (!bearer || !workspaceCredential)) {
			throw new Error(
				loginError ??
					`A signed-in owner is required to enroll the external-agent principal. Run \`tedix login --workspace ${workspace}\`.`,
			);
		}
		const enrolled = await enrollExternalAgentPrincipal({
			workspace,
			organization,
			workspaceCredential,
			mcpUrl: workspaceCredential?.mcpUrl ?? options.url,
			oauthBearer: bearer,
			agentKey: options.agentKey,
			displayName: options.agentDisplayName,
			harness: options.agentHarness,
			scopes: options.agentScopes,
			resumeEnrollmentOnly,
		});
		const result = {
			workspace,
			slot: enrolled.slot,
			principalId: enrolled.profile.principalId,
			key: enrolled.profile.key,
			displayName: enrolled.profile.displayName,
			organizationId: enrolled.profile.organizationId,
			mcpUrl: enrolled.profile.mcpUrl,
			scopes: enrolled.profile.scopes,
			credentialStored: true,
			session: null,
			alreadyEnrolled: enrolled.existingProfile,
		};
		if (options.json) console.log(JSON.stringify(result, null, 2));
		else {
			console.log(
				`${enrolled.existingProfile ? "External-agent principal already enrolled" : "Enrolled external-agent principal"} ${enrolled.profile.key} for workspace "${workspace}".`,
			);
			console.log(`  organization: ${enrolled.profile.organizationId}`);
			console.log(`  Agent sessions started later reuse this principal.`);
		}
		return;
	}
	if (subcommand === "start") {
		const status = externalAgentStatus(
			workspace,
			organization,
			options.agentHarness,
		);
		const configured = status.configured === true;
		const ownerNeeded =
			!configured ||
			Boolean(
				organization &&
				!externalAgentNamesOrganization(workspace, organization),
			);
		const { auth, loginError } = ownerNeeded
			? await resolveStoredLoginAuth(workspace)
			: { auth: null, loginError: undefined };
		const oauthTokens = await auth?.oauthProvider?.tokens();
		const bearer =
			auth?.headers.Authorization?.replace(/^Bearer /, "") ??
			oauthTokens?.access_token;
		const workspaceCredential = ownerNeeded
			? (readWorkspaceCredentials(workspace) ?? undefined)
			: undefined;
		if (!configured && (!bearer || !workspaceCredential)) {
			throw new Error(
				loginError ??
					`A signed-in owner is required to bootstrap external-agent identity. Run \`tedix login --workspace ${workspace}\`.`,
			);
		}
		const started = await startExternalAgentSession({
			workspace,
			workspaceCredential,
			organization,
			mcpUrl: workspaceCredential?.mcpUrl ?? options.url,
			oauthBearer: bearer,
			agentKey: options.agentKey,
			displayName: options.agentDisplayName,
			harness: options.agentHarness,
			harnessVersion: options.agentHarnessVersion,
			modelProvider: options.agentModelProvider,
			modelId: options.agentModelId,
			modelVersion: options.agentModelVersion,
			scopes: options.agentScopes,
			...(process.env.TEDIX_CLI_COMPONENT === "dispatcher" && {
				sessionExchangeTimeoutMs: RUNNER_CREDENTIAL_EXCHANGE_MS,
			}),
		});
		const result = {
			workspace,
			principalId: started.profile.principalId,
			principalKey: started.profile.key,
			session: started.session,
			mcpUrl: started.profile.mcpUrl,
			scopes: started.profile.scopes,
			credentialStored: true,
			activation: `TEDIX_EXTERNAL_AGENT=${started.profile.key}`,
		};
		if (options.json) console.log(JSON.stringify(result, null, 2));
		else {
			console.log(
				`Started external Agent-Session ${started.session.externalSessionKey} for ${started.profile.key}.`,
			);
			// Surface the granted scopes so the operator can see the privilege
			// level (least-privilege visibility). Pass --agent-scopes to change it.
			console.log(
				`  Granted scopes: ${started.profile.scopes.join(", ")}${options.agentScopes ? "" : " (default; override with --agent-scopes)"}`,
			);
			console.log(
				`  Activate it for subsequent calls: export TEDIX_EXTERNAL_AGENT=${started.profile.key}\n  (An agent shell that does not keep exports needs TEDIX_EXTERNAL_AGENT=${started.profile.key} before each \`tedix work\` command.)`,
			);
			console.log(
				started.profile.aihClient
					? "  Agent identity (M2M client) saved with mode 0600 (secret redacted); no API key was created."
					: "  Dedicated credential saved with mode 0600 (secret redacted).",
			);
		}
		return;
	}
	if (subcommand === "checkpoint") {
		const workItemId = agentArgs[0];
		if (!workItemId || !looksLikeUuid(workItemId)) {
			throw new Error(
				"Usage: tedix agent checkpoint <work-item-uuid> --note <summary> --idempotency-key <key> [--evidence <ref,ref>] [--artifact-ref <ref>]",
			);
		}
		if (!options.workNote?.trim() || !options.idempotencyKey?.trim()) {
			throw new Error(
				"agent checkpoint requires --note <summary> and --idempotency-key <key>.",
			);
		}
		const checkpoint = await checkpointExternalAgentKnowledge({
			workspace,
			workItemId,
			summary: options.workNote.trim(),
			idempotencyKey: options.idempotencyKey.trim(),
			evidenceRefs:
				options.workEvidence
					?.split(",")
					.map((value) => value.trim())
					.filter(Boolean) ?? [],
			artifactRef: options.agentArtifactRef,
		});
		if (options.json) console.log(JSON.stringify(checkpoint, null, 2));
		else
			console.log(`Recorded knowledge checkpoint for Work Item ${workItemId}.`);
		return;
	}
	if (subcommand === "finish") {
		const workItemId = agentArgs[0];
		if (workItemId && !looksLikeUuid(workItemId)) {
			throw new Error("agent finish Work Item must be a UUID when provided.");
		}
		if (options.agentNoHandoffReason && options.agentZeroWorkReason) {
			throw new Error(
				"agent finish accepts either --no-handoff-reason or --zero-work-reason, not both.",
			);
		}
		if (options.agentNoHandoffReason && !workItemId) {
			throw new Error("Explicit no-handoff finish requires a Work Item UUID.");
		}
		if (options.agentZeroWorkReason && workItemId) {
			throw new Error(
				"Zero-work finish must not name a Work Item; use --no-handoff-reason for governed work.",
			);
		}
		const ended = await finishExternalAgentSession({
			workspace,
			workItemId,
			idempotencyKey: options.idempotencyKey,
			noHandoffReason: options.agentNoHandoffReason,
			zeroWorkReason: options.agentZeroWorkReason,
		});
		if (options.json)
			console.log(JSON.stringify({ finished: true, session: ended }));
		else
			console.log(
				`Finished external Agent-Session ${ended.externalSessionKey}; knowledge disposition is durable.`,
			);
		return;
	}
	if (subcommand === "rename") {
		const { auth, loginError } = await resolveStoredLoginAuth(workspace);
		const oauthTokens = await auth?.oauthProvider?.tokens();
		const bearer =
			auth?.headers.Authorization?.replace(/^Bearer /, "") ??
			oauthTokens?.access_token;
		if (!bearer) {
			throw new Error(
				loginError ??
					"agent rename requires a signed-in owner/admin workspace.",
			);
		}
		const renamed = await renameExternalAgentPrincipal({
			workspace,
			oauthBearer: bearer,
			mcpUrl: readWorkspaceCredentials(workspace)?.mcpUrl,
			organization,
			displayName: options.agentDisplayName,
		});
		if (options.json) console.log(JSON.stringify(renamed, null, 2));
		else
			console.log(
				`Renamed external-agent principal ${renamed.key}: "${renamed.previous}" -> "${renamed.displayName}". The key is unchanged.`,
			);
		return;
	}
	if (subcommand === "reconcile") {
		const { auth, loginError } = await resolveStoredLoginAuth(workspace);
		const oauthTokens = await auth?.oauthProvider?.tokens();
		const bearer =
			auth?.headers.Authorization?.replace(/^Bearer /, "") ??
			oauthTokens?.access_token;
		if (!bearer) {
			throw new Error(
				loginError ??
					"agent reconcile requires a signed-in owner/admin workspace.",
			);
		}
		const staleBefore =
			options.agentStaleBefore ??
			new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString();
		const sessions = await listStaleExternalAgentKnowledgeSessions({
			workspace,
			oauthBearer: bearer,
			staleBefore,
			limit: options.limit,
		});
		if (options.json) console.log(JSON.stringify(sessions, null, 2));
		else if (sessions.length === 0) {
			console.log(`No unresolved stale Agent-Sessions before ${staleBefore}.`);
		} else {
			console.log(
				`${sessions.length} unresolved stale Agent-Session(s) before ${staleBefore}:`,
			);
			for (const session of sessions) {
				console.log(
					`  ${String(session.externalSessionKey)}  last seen ${String(session.lastSeenAt)}`,
				);
			}
		}
		return;
	}
	throw new Error(
		`Unknown agent command "${subcommand}". Usage: tedix agent enroll|start|status|migrate-store|rename|checkpoint|finish|reconcile|end`,
	);
}
