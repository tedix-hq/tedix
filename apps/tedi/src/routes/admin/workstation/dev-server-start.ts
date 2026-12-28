import type { WorkstationPreviewDeclaration } from "@tedix/api-contract/schemas/workstation-preview";
import { coreDb } from "@tedix/db/core-store/scope";
import { getOrganizationDomain } from "@tedix/db/queries/organization-domains";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { errorMessage } from "@tedix/worker-kit/error-message";
import type { Context } from "hono";
import type { AppEnv } from "../../../types";
import { startCheckoutOperation } from "../../../workstation/checkout-lock";
import { workstationWaitForPort } from "../../../workstation/computer-body";
import { commandMayPush } from "../../../workstation/push-publication";
import { parseCwd } from "./bootstrap-readiness";
import {
	ACTIVE_WORKSTATION_BINDING,
	DEFAULT_PROCESS_TAIL_BYTES,
} from "./constants";
import {
	markWorkstationBodyStatus,
	persistentWorkstationEnvelope,
} from "./envelope";
import {
	prepareWorkstationFastSafe,
	scheduleRepoSyncForExecution,
} from "./prepare";
import { admitNativeCheckout } from "./native-checkout-admission";
import { parsePort } from "./process-input";
import { buildJobCommand } from "./process-command";
import {
	processContextFromBody,
	workstationCorrelationFromBody,
} from "./process-context";
import {
	buildWorkstationProcessEvidence,
	parseJsonBody,
	readJobStatus,
	workstationSessionSelectionForRequest,
} from "./process-runtime";
import { applyRequestScopedWorkstationEgressContext } from "./request-egress";
import {
	assertCheckoutAuthority,
	clampPositive,
	isRecoverableWorkstationSandboxError,
	parseProcessId,
	repoReady,
	workstationErrorStatus,
	workstationPreparation,
} from "./shared";
import type { WorkstationSessionSelection } from "./types";

/**
 * A started dev-server port becomes the declared preview for the lease: the
 * declaration is persisted on the dev-server session and is the only port the
 * preview open path serves. The declaration outlives no lease — its expiry is
 * capped by the lease's own expiresAt — and the preview revoke path is what
 * ends it early.
 */
function declareDevServerPreview(
	body: Record<string, unknown>,
	session: WorkstationSessionSelection,
	port: number,
): WorkstationPreviewDeclaration {
	const lease = session.leaseBundle?.workstationLease;
	const declaredAt = new Date().toISOString();
	const ttlMs = clampPositive(body.previewTtlMs, 30 * 60_000, 60 * 60_000);
	let expiresAt = new Date(Date.parse(declaredAt) + ttlMs).toISOString();
	if (lease?.expiresAt && lease.expiresAt < expiresAt)
		expiresAt = lease.expiresAt;
	return {
		id: crypto.randomUUID(),
		mode: "computer_port",
		port,
		path: "/",
		declaredAt,
		expiresAt,
		revokedAt: null,
		leaseId: session.leaseId,
		workstationId: session.workstationId,
		sessionId: session.sessionId,
		attemptId: lease?.attemptId ?? null,
		workItemId: lease?.workItemId ?? null,
		...(lease?.bodyGenerationId
			? { bodyGenerationId: lease.bodyGenerationId }
			: {}),
	};
}

export async function startWorkstationDevServer(c: Context<AppEnv>) {
	const body = await parseJsonBody(c);
	if (!body) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
	const command =
		typeof body.command === "string" && body.command.trim()
			? body.command.trim()
			: "bun run dev";
	if (commandMayPush(command))
		return c.json({ ok: false, error: "Use exec for Git publication." }, 400);
	const port = parsePort(body.port, 3000);
	if (port === null) {
		return c.json(
			{ ok: false, error: "port must be an integer between 1024 and 65535" },
			400,
		);
	}
	const processId = parseProcessId(body.processId, `dev-${port}`);
	if (!processId) {
		return c.json(
			{
				ok: false,
				error:
					"processId must start with a letter or number and contain only letters, numbers, underscores, dots, colons, or hyphens",
			},
			400,
		);
	}

	const selectedSession = await workstationSessionSelectionForRequest(
		c,
		body,
		"dev-server",
	);
	if (!selectedSession.ok) {
		return c.json(
			{ ok: false, error: selectedSession.error },
			workstationErrorStatus(selectedSession.status),
		);
	}
	const session = selectedSession.session;
	let state = await prepareWorkstationFastSafe(
		c,
		workstationPreparation(session),
	);
	await applyRequestScopedWorkstationEgressContext(c, body, session);
	if (state.setupError) {
		const envelope = await persistentWorkstationEnvelope(
			c,
			state,
			"blocked",
			session.sessionKind,
			{
				...workstationCorrelationFromBody(body),
				participantId: session.participantId,
				session,
				sessionId: session.sessionId,
			},
		);
		await markWorkstationBodyStatus(c, "blocked");
		return c.json({
			ok: false,
			command,
			bodyAdapter: ACTIVE_WORKSTATION_BINDING.bodyAdapter,
			error: state.setupError,
			port,
			portReady: false,
			repoSync: state.repoSync,
			sandboxKind: ACTIVE_WORKSTATION_BINDING.adapterKind,
			setupError: state.setupError,
			tools: state.tools,
			preview: { mode: "computer_port", port, publicUrl: null },
			...envelope,
		});
	}
	scheduleRepoSyncForExecution(c, state);
	let cwd = parseCwd(body.cwd, state.repoSync);
	const admission = await admitNativeCheckout(c, state, cwd);
	if (!admission.ok) {
		return c.json(
			{
				ok: false,
				command,
				bodyAdapter: ACTIVE_WORKSTATION_BINDING.bodyAdapter,
				error: admission.error,
				port,
				portReady: false,
				repoSync: state.repoSync,
			},
			409,
		);
	}
	const processContext = processContextFromBody(
		c,
		body,
		session,
		null,
		admission,
	);
	let { paths, wrappedCommand, metadata } = buildJobCommand(
		processId,
		command,
		cwd,
		processContext,
		null,
	);
	let execution: { id: string } | null = null;
	try {
		execution = await startCheckoutOperation(c.get("sandbox"), {
			command: wrappedCommand,
			metadata,
			executionId: processId,
			mode: "shared",
			authorize: () => assertCheckoutAuthority(c),
		});
	} catch (err) {
		const launchError = err;
		if (!execution) {
			const error =
				state.setupError && isRecoverableWorkstationSandboxError(launchError)
					? state.setupError
					: errorMessage(launchError);
			const envelope = await persistentWorkstationEnvelope(
				c,
				state,
				"blocked",
				session.sessionKind,
				{
					...workstationCorrelationFromBody(body),
					participantId: session.participantId,
					session,
					sessionId: session.sessionId,
				},
			);
			await markWorkstationBodyStatus(c, "blocked");
			return c.json({
				ok: false,
				command,
				processId,
				bodyAdapter: ACTIVE_WORKSTATION_BINDING.bodyAdapter,
				error,
				port,
				portReady: false,
				repoSync: state.repoSync,
				sandboxKind: ACTIVE_WORKSTATION_BINDING.adapterKind,
				setupError: state.setupError,
				tools: state.tools,
				preview: { mode: "computer_port", port, publicUrl: null },
				...envelope,
			});
		}
	}

	let portReady = true;
	let portError: string | null = null;
	try {
		await workstationWaitForPort(c.get("sandbox"), port, {
			timeout: clampPositive(body.waitForPortMs, 60_000, 180_000),
		});
	} catch (error) {
		portReady = false;
		portError = errorMessage(error);
	}
	const status =
		portReady &&
		(workstationPreparation(session) === "shell" || repoReady(state.repoSync))
			? "ready"
			: "degraded";
	const previewDeclaration = portReady
		? declareDevServerPreview(body, session, port)
		: null;
	const envelope = await persistentWorkstationEnvelope(
		c,
		state,
		status,
		session.sessionKind,
		{
			...workstationCorrelationFromBody(body),
			participantId: session.participantId,
			session,
			sessionId: session.sessionId,
			...(previewDeclaration
				? { sessionMetadata: { preview: previewDeclaration } }
				: {}),
		},
	);
	await markWorkstationBodyStatus(c, status);
	if (!portReady) {
		const failedJob = await readJobStatus(c, processId);
		return c.json({
			ok: false,
			command,
			bodyAdapter: ACTIVE_WORKSTATION_BINDING.bodyAdapter,
			error: `Computer dev-server port ${port} is not ready: ${portError ?? "probe failed"}`,
			leaseId: session.leaseId,
			participantId: session.participantId,
			participantTediId: session.participantTediId,
			port,
			portReady: false,
			preview: { mode: "computer_port", port, publicUrl: null },
			processId,
			process: null,
			job: failedJob,
			repoSync: state.repoSync,
			sandboxKind: ACTIVE_WORKSTATION_BINDING.adapterKind,
			sessionId: session.sessionId,
			sessionKind: session.sessionKind,
			workstationId: session.workstationId,
			...envelope,
		});
	}

	const orgId = c.get("tediConfig").organizationId;
	let browserUrl: string | null = null;
	if (
		orgId &&
		previewDeclaration?.bodyGenerationId &&
		envelope.workstationPersistence.status === "persisted"
	) {
		try {
			const db = coreDb(c.env);
			const [organization, domain] = await Promise.all([
				getOrganizationProfile(db, orgId),
				getOrganizationDomain(db, orgId),
			]);
			const os = URL.parse(c.env.OS_URL ?? "");
			if (
				os &&
				organization &&
				/^[a-z0-9][a-z0-9-]*$/.test(organization.slug)
			) {
				os.hostname = `${organization.slug}.${os.hostname}`;
				const origin =
					domain?.status === "active" && domain.providerHostnameId
						? `https://${domain.hostname}`
						: os.origin;
				const target = [
					orgId,
					session.participantTediId,
					session.leaseId,
					previewDeclaration.id,
				]
					.map(encodeURIComponent)
					.join("/");
				browserUrl = new URL(`/api/computer-preview/open/${target}`, origin)
					.href;
			}
		} catch (error) {
			console.warn("[workstation] dev-server preview URL unavailable", {
				processId,
				leaseId: session.leaseId,
				error: errorMessage(error),
			});
		}
	}
	return c.json({
		ok: true,
		command,
		bodyAdapter: ACTIVE_WORKSTATION_BINDING.bodyAdapter,
		leaseId: session.leaseId,
		port,
		participantId: session.participantId,
		participantTediId: session.participantTediId,
		portReady,
		preview: {
			mode: "computer_port",
			port,
			publicUrl: null,
			browserUrl,
			declaration: previewDeclaration,
		},
		sessionId: session.sessionId,
		sessionKind: session.sessionKind,
		workstationId: session.workstationId,
		processId,
		process: null,
		job: {
			id: processId,
			processId,
			found: true,
			command,
			context: processContext,
			cwd,
			logDir: paths.logDir,
			stdoutPath: paths.stdoutPath,
			stderrPath: paths.stderrPath,
			process: null,
			running: true,
			terminal: false,
			exitCode: null,
			canceled: false,
			canceledAt: null,
			timeoutMs: null,
			timedOut: false,
			timedOutAt: null,
			startedAt: null,
			endedAt: null,
			tailBytes: DEFAULT_PROCESS_TAIL_BYTES,
			stdoutBytes: null,
			stderrBytes: null,
			stdoutTruncated: false,
			stderrTruncated: false,
			stdoutTail: "",
			stderrTail: "",
			artifactRefs: [],
			artifactWriteStatus: {
				reason: "process_not_terminal",
				status: "skipped",
			},
			evidence: buildWorkstationProcessEvidence(
				c,
				{
					id: processId,
					processId,
					found: true,
					command,
					context: processContext,
					cwd,
					logDir: paths.logDir,
					stdoutPath: paths.stdoutPath,
					stderrPath: paths.stderrPath,
					process: null,
					running: true,
					terminal: false,
					exitCode: null,
					canceled: false,
					canceledAt: null,
					timeoutMs: null,
					timedOut: false,
					timedOutAt: null,
					startedAt: null,
					endedAt: null,
					tailBytes: DEFAULT_PROCESS_TAIL_BYTES,
					stdoutBytes: null,
					stderrBytes: null,
					stdoutTruncated: false,
					stderrTruncated: false,
					stdoutTail: "",
					stderrTail: "",
				},
				{
					body,
					cwd,
					eventType: "workstation.process.started",
				},
			),
		},
		repoSync: state.repoSync,
		sandboxKind: ACTIVE_WORKSTATION_BINDING.adapterKind,
		...envelope,
	});
}
