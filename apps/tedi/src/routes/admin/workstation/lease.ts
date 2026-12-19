import { coreDb } from "@tedix/db/core-store/scope";
import { coreStoreReady } from "../../../core-store";
import { startCheckoutOperation } from "../../../workstation/checkout-lock";
import { WorkstationBootstrapReadinessSchema } from "@tedix/api-contract/schemas/workstation-bootstrap";
import { scrubText } from "@tedix/context-core/trace-safety";
import { errorMessage } from "@tedix/worker-kit/error-message";
import type { Context } from "hono";
import type { AppEnv } from "../../../types";
import type { WorkstationRuntimeBody } from "../../../workstation/computer-body";
import { isWorkstationPath, WORKSTATION_DIR } from "../../../workstation/paths";
import {
	getWorkstationLeaseBundle,
	releaseWorkstationLease,
} from "../../../workstation/persistence";
import { persistWorkstationRecoveryCheckpoint } from "../../../workstation/recovery-checkpoint";
import { destroySandboxWithTimeout } from "../../../workstation/sandbox-destroy";
import {
	ACTIVE_WORKSTATION_BINDING,
	CHECKOUT_CLOSING_MARKER,
} from "./constants";
import {
	workstationErrorStatus,
	workstationLeaseNotFound,
	assertCheckoutAuthority,
	shellSingleQuote,
	stringBodyValue,
	traceIdFromRequest,
} from "./shared";
import {
	parseJsonBody,
	workstationSessionSelectionForRequest,
} from "./process-runtime";
import {
	workstationRecoveryCheckpointKeys,
	preparedPreflight,
	checkpointNative,
	recoveryCheckpointOperation,
} from "./recovery-checkpoint";

export async function readWorkstationStatus(c: Context<AppEnv>) {
	const body = (await parseJsonBody(c)) ?? {};
	const selectedSession = await workstationSessionSelectionForRequest(
		c,
		body,
		"shell",
	);
	if (!selectedSession.ok) {
		return c.json(
			{ ok: false, error: selectedSession.error },
			workstationErrorStatus(selectedSession.status),
		);
	}
	if (!coreStoreReady(c.env)) {
		return c.json(
			{ ok: false, error: "workstation persistence is not configured" },
			503,
		);
	}
	const bundle = await getWorkstationLeaseBundle(
		coreDb(c.env),
		selectedSession.session.leaseId,
	);
	if (!bundle) {
		return c.json(
			{
				ok: false,
				error: `workstation lease not found: ${selectedSession.session.leaseId}`,
			},
			404,
		);
	}
	const metadata = bundle.workstation.metadata;
	const parsedBootstrap = WorkstationBootstrapReadinessSchema.safeParse(
		metadata.bootstrapReadiness,
	);
	const bootstrap = parsedBootstrap.success ? parsedBootstrap.data : null;
	const ready =
		bundle.workstation.status === "ready" &&
		bootstrap?.environmentReady === true;

	return c.json({
		ok: true,
		ready,
		status: bundle.workstation.status,
		bootstrap,
		readiness: bootstrap?.dimensions ?? null,
		bodyAdapter:
			typeof metadata.bodyAdapter === "string"
				? metadata.bodyAdapter
				: ACTIVE_WORKSTATION_BINDING.bodyAdapter,
		credentials: metadata.credentials ?? null,
		repoSync: metadata.repoSync ?? null,
		runtimeKind:
			typeof metadata.runtimeKind === "string" ? metadata.runtimeKind : "agent",
		sandboxKind:
			typeof metadata.sandboxKind === "string"
				? metadata.sandboxKind
				: ACTIVE_WORKSTATION_BINDING.adapterKind,
		setupError:
			typeof metadata.setupError === "string" ? metadata.setupError : null,
		tools: metadata.tools ?? null,
		workstationRoot:
			typeof metadata.workstationRoot === "string"
				? metadata.workstationRoot
				: WORKSTATION_DIR,
		workstation: bundle.workstation,
		workstationLease: bundle.workstationLease,
		workstationPersistence: { status: "persisted" as const },
	});
}

export async function releaseWorkstation(c: Context<AppEnv>) {
	const body = await parseJsonBody(c);
	if (!body) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
	const leaseId = stringBodyValue(body, "leaseId");
	if (!leaseId) {
		return c.json({ ok: false, error: "leaseId is required" }, 400);
	}
	if (!coreStoreReady(c.env)) {
		return c.json(
			{
				error: "workstation persistence is not configured (DB unbound)",
				leaseId,
				ok: false,
				workstationPersistence: { status: "skipped" },
			},
			503,
		);
	}
	const tediConfig = c.get("tediConfig");
	const bundle = await getWorkstationLeaseBundle(coreDb(c.env), leaseId);
	if (
		!bundle ||
		bundle.workstationLease.organizationId !== tediConfig.organizationId
	)
		return workstationLeaseNotFound(c);
	if (
		c.get("workstationRuntimeSelection")?.leaseId !== leaseId ||
		c.get("workstationRuntimeSelection")?.workstationId !==
			bundle.workstationLease.workstationId ||
		bundle.workstationLease.workItemId !==
			(c.get("workstationRuntimeSelection")?.workItemId ?? null) ||
		bundle.workstationLease.participants.find((p) => p.role === "lead")
			?.tediId !== tediConfig.id
	)
		return c.json(
			{ ok: false, error: "Computer release requires its owner", leaseId },
			403,
		);
	let destroyedSuccessfully = false;
	async function finishRelease(
		result: Extract<
			Awaited<ReturnType<typeof releaseWorkstationLease>>,
			{ ok: true }
		>,
	) {
		// A released ledger does not prove destruction completed. Retry cleanup
		// against this exact immutable lease body after an interrupted release.
		let nativeSnapshot:
			| Awaited<ReturnType<WorkstationRuntimeBody["snapshotForResume"]>>
			| { status: "failed"; error: string };
		try {
			nativeSnapshot = await c.get("sandbox").snapshotForResume();
		} catch (error) {
			nativeSnapshot = {
				status: "failed",
				error: scrubText(errorMessage(error)).slice(0, 700),
			};
		}

		let adapterCleanup: {
			error?: string;
			status: "destroyed" | "failed" | "timed_out";
		};
		try {
			const destroyed = await destroySandboxWithTimeout(c.get("sandbox"), {
				timeoutMs: 30_000,
			});
			destroyedSuccessfully = destroyed.completed && !destroyed.timedOut;
			adapterCleanup = {
				status: destroyedSuccessfully ? "destroyed" : "timed_out",
			};
			await c
				.get("runtimeBodyLauncher")
				?.terminateGeneration("workstation lease released");
		} catch (error) {
			adapterCleanup = { error: errorMessage(error), status: "failed" };
		}

		return c.json({
			adapterCleanup,
			nativeSnapshot,
			// The caller retries on `ok: false` and its retry destroys the container
			// again, so the reason has to travel with the refusal. Buried in
			// `adapterCleanup.error` it reached no log: a release that failed on
			// every attempt looked identical to one that had never been tried.
			...(adapterCleanup.status === "destroyed"
				? {}
				: {
						error: `workstation adapter cleanup ${adapterCleanup.status}${
							adapterCleanup.error
								? `: ${scrubText(adapterCleanup.error).slice(0, 700)}`
								: ""
						}`,
					}),
			alreadyReleased: result.alreadyReleased,
			leaseId,
			ok: adapterCleanup.status === "destroyed",
			workstation: result.bundle.workstation,
			workstationLease: result.bundle.workstationLease,
			workstationPersistence: { status: "persisted" },
		});
	}
	if (bundle.workstationLease.status === "released")
		return finishRelease({ ok: true, alreadyReleased: true, bundle });
	try {
		// The lease may have changed while this release waited for other writers.
		const current = await getWorkstationLeaseBundle(coreDb(c.env), leaseId);
		if (
			!current ||
			current.workstationLease.organizationId !== tediConfig.organizationId
		)
			return workstationLeaseNotFound(c);
		if (
			current.workstationLease.workstationId !==
				bundle.workstationLease.workstationId ||
			current.workstationLease.workItemId !==
				bundle.workstationLease.workItemId ||
			current.workstationLease.participants.find((p) => p.role === "lead")
				?.tediId !== tediConfig.id
		)
			throw new Error("Release lease authority changed");
		const recordedRepo = current.workstationLease.metadata.repoSync;
		// A repository-mode request can be blocked before any checkout exists.
		// There is no repository to checkpoint in that exact state, and refusing
		// release would pin the task to an unusable Computer forever.
		const noConfiguredCheckout =
			recordedRepo &&
			typeof recordedRepo === "object" &&
			!Array.isArray(recordedRepo) &&
			recordedRepo.configured === false &&
			recordedRepo.status === "not_configured" &&
			!recordedRepo.workdir;
		const preserveRepositoryChanges =
			body.preserveChanges === true && !noConfiguredCheckout;
		if (
			preserveRepositoryChanges &&
			current.workstationLease.status !== "released"
		) {
			// Acquisition may still carry the shell root; only the current lease
			// identifies the repository this release must preserve.
			const cwd =
				recordedRepo &&
				typeof recordedRepo === "object" &&
				!Array.isArray(recordedRepo)
					? recordedRepo.workdir
					: null;
			if (
				typeof cwd !== "string" ||
				!isWorkstationPath(cwd) ||
				cwd.includes("\0") ||
				cwd.split("/").some((part) => part === "." || part === "..")
			)
				return c.json(
					{
						ok: false,
						error: "Computer release requires its recorded repository cwd",
						leaseId,
					},
					400,
				);
			const checkpoint = await recoveryCheckpointOperation(
				c,
				cwd,
				preparedPreflight(bundle.workstationLease.metadata) ?? undefined,
				(input) =>
					persistWorkstationRecoveryCheckpoint({
						...input,
						...workstationRecoveryCheckpointKeys(c),
						storage: c.env.TEDI_STORAGE ?? null,
						workdir: cwd,
						reason: "computer-release",
					}),
				leaseId,
				true,
			);
			if (checkpoint.status !== "clean" && checkpoint.status !== "persisted")
				return c.json({
					ok: false,
					leaseId,
					error: `Computer retained because repository preservation failed: ${scrubText(checkpoint.error ?? checkpoint.status).slice(0, 2000)}`,
					checkpoint,
				});
		}
		if (!preserveRepositoryChanges) {
			const closed = await checkpointNative(
				c.get("sandbox"),
				"/",
				() => assertCheckoutAuthority(c, true),
				{ closingLeaseId: leaseId },
			).exec("true");
			if (closed.exitCode !== 0)
				throw new Error("Failed to fence closing workstation");
		}
		await assertCheckoutAuthority(c, true);

		const result = await releaseWorkstationLease(
			c.env.API_SERVICE,
			coreDb(c.env),
			leaseId,
			{
				expectedOrganizationId: tediConfig.organizationId,
				releaseContext: {
					reason: stringBodyValue(body, "reason"),
					releasedBySlug: tediConfig.slug,
					releasedByTediId: tediConfig.id,
					traceId: traceIdFromRequest(c) ?? stringBodyValue(body, "traceId"),
				},
			},
		);
		if (!result.ok) {
			if (result.reason !== "not_lease_lead")
				return workstationLeaseNotFound(c);

			// A definite refusal is safe to reopen only with fresh unchanged authority.
			const reopened = await startCheckoutOperation(c.get("sandbox"), {
				command: `test "$(cat ${shellSingleQuote(CHECKOUT_CLOSING_MARKER)})" = ${shellSingleQuote(leaseId)} && rm -- ${shellSingleQuote(CHECKOUT_CLOSING_MARKER)}`,
				allowClosing: true,
				timeout: 40000,
				authorize: () => assertCheckoutAuthority(c, true),
			});
			const reopenResult = await reopened.process.output({
				encoding: "utf8",
				timeout: 55000,
			});
			if (reopenResult.exitCode !== 0)
				throw new Error("Failed to reopen retained workstation");

			return c.json(
				{
					error: "only the lead tedi may release the workstation lease",
					leadTediId: result.leadTediId,
					leaseId,
					ok: false,
					reason: result.reason,
				},
				403,
			);
		}
		return await finishRelease(result);
	} catch (error) {
		return c.json({
			ok: false,
			leaseId,
			error: `Computer retained: ${scrubText(errorMessage(error))}`,
		});
	}
}
