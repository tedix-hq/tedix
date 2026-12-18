import type { DbClient } from "@tedix/db/client";
import { joinWorkstationLease as joinWorkstationLeaseRows } from "@tedix/db/queries/workstation-participants";
import { releaseWorkstationLease as releaseWorkstationLeaseRows } from "@tedix/db/queries/workstation-release";
import type {
	WorkstationLeaseRow,
	WorkstationParticipantRow,
	WorkstationRow,
	WorkstationSessionRow,
} from "@tedix/db/schema/workstations";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	joinWorkstationLease,
	releaseWorkstationLease,
	workstationLeaseRowToContract,
	workstationParticipantRowToContract,
	workstationRowToContract,
	workstationSessionRowToContract,
} from "./persistence";

vi.mock("@tedix/db/queries/workstation-participants", () => ({
	joinWorkstationLease: vi.fn(),
}));
vi.mock("@tedix/db/queries/workstation-release", () => ({
	releaseWorkstationLease: vi.fn(),
}));

describe("workstation persistence", () => {
	const workstation: WorkstationRow = {
		id: "workstation-1",
		profileId: "general",
		orgId: "org-1",
		status: "ready",
		seats: [
			{
				role: "lead",
				slug: "cto",
				tediId: "tedi-1",
				permissionScopes: [],
			},
		],
		capabilities: ["repo", "shell"],
		adapters: ["sandbox-workstation"],
		artifactRefs: [],
		metadata: {},
		createdAt: "2026-08-01T00:00:00.000Z",
		updatedAt: "2026-08-01T00:00:00.000Z",
	};

	const participant: WorkstationParticipantRow = {
		id: "participant-1",
		leaseId: "lease-1",
		orgId: "org-1",
		tediId: "tedi-1",
		slug: "cto",
		role: "lead",
		status: "active",
		permissionScopes: [],
		joinedAt: "2026-08-01T00:00:00.000Z",
		leftAt: null,
		metadata: {},
	};
	const session: WorkstationSessionRow = {
		id: "session-1",
		leaseId: "lease-1",
		orgId: "org-1",
		participantId: "participant-1",
		kind: "shell",
		adapter: "sandbox-workstation",
		status: "ready",
		sessionKey: null,
		externalId: null,
		artifactRefs: [],
		startedAt: "2026-08-01T00:00:00.000Z",
		endedAt: null,
		metadata: {},
	};
	const lease: WorkstationLeaseRow = {
		id: "lease-1",
		workstationId: "workstation-1",
		profileId: "general",
		orgId: "org-1",
		workItemId: null,
		attemptId: null,
		repositoryPath: null,
		repoStartSha: null,
		preparedStartSha: null,
		kernelRunId: null,
		traceBundleId: null,
		status: "active",
		capabilities: ["shell"],
		adapters: ["sandbox-workstation"],
		approvalIds: [],
		payloadRevision: null,
		artifactRefs: [],
		metadata: {},
		bodyGenerationId: null,
		bodyGenerationKind: null,
		bodyGenerationStatus: null,
		bodyGenerationTokenHash: null,
		bodyGenerationTokenExpiresAt: null,
		bodyGenerationExternalId: null,
		bodyGenerationHeartbeatAt: null,
		bodyInstanceId: null,
		bodyInstanceName: null,
		bodyInstanceObservedAt: null,
		createdAt: "2026-08-01T00:00:00.000Z",
		updatedAt: "2026-08-01T00:00:00.000Z",
		expiresAt: null,
		releasedAt: null,
	};

	it("maps a workstation row without leaking persistence timestamps", () => {
		const contract = workstationRowToContract(workstation);
		expect(contract.organizationId).toBe("org-1");
		expect(contract).not.toHaveProperty("createdAt");
		expect(contract).not.toHaveProperty("orgId");
	});

	it("assembles participants and sessions into the lease contract", () => {
		const contract = workstationLeaseRowToContract(
			lease,
			[workstationParticipantRowToContract(participant)],
			[workstationSessionRowToContract(session)],
		);
		expect(contract.participants[0]).not.toHaveProperty("orgId");
		expect(contract.sessions[0]).not.toHaveProperty("orgId");
		expect(contract).not.toHaveProperty("bodyGenerationTokenHash");
	});

	const db = {} as DbClient;
	const bundle = {
		workstation,
		workstationLease: {
			...lease,
			participants: [participant],
			sessions: [session],
		},
	};

	it.each(["join", "release"] as const)(
		"returns the committed %s result when lease sync fails",
		async (operation) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const service = {
				syncWorkstationLease: vi
					.fn()
					.mockRejectedValueOnce(new Error("unsafe RPC error details")),
			};
			try {
				if (operation === "join") {
					vi.mocked(joinWorkstationLeaseRows).mockResolvedValueOnce({
						ok: true,
						added: [participant.tediId],
						bundle,
					});
					await expect(
						joinWorkstationLease(service, db, lease.id, [
							{ tediId: participant.tediId },
						]),
					).resolves.toMatchObject({
						ok: true,
						added: [participant.tediId],
						bundle: { workstationLease: { id: lease.id } },
					});
				} else {
					vi.mocked(releaseWorkstationLeaseRows).mockResolvedValueOnce({
						ok: true,
						alreadyReleased: false,
						bundle: {
							...bundle,
							workstationLease: {
								...bundle.workstationLease,
								status: "released",
							},
						},
					});
					await expect(
						releaseWorkstationLease(service, db, lease.id, {
							releaseContext: { releasedByTediId: participant.tediId },
						}),
					).resolves.toMatchObject({
						ok: true,
						alreadyReleased: false,
						bundle: { workstationLease: { id: lease.id, status: "released" } },
					});
				}
				expect(service.syncWorkstationLease).toHaveBeenCalledExactlyOnceWith({
					orgId: lease.orgId,
					leaseId: lease.id,
				});
				expect(warn).toHaveBeenCalledExactlyOnceWith(
					"[workstation] post-commit lease sync failed",
					{ orgId: lease.orgId, leaseId: lease.id, operation },
				);
			} finally {
				warn.mockRestore();
			}
		},
	);
});
