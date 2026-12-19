import { coreDb } from "@tedix/db/core-store/scope";
import { errorMessage } from "@tedix/worker-kit/error-message";
import type { Context } from "hono";
import { coreStoreReady } from "../../../core-store";
import type { AppEnv } from "../../../types";
import {
	joinWorkstationLease,
	type WorkstationJoinContext,
	type WorkstationJoinSeat,
} from "../../../workstation/persistence";
import { ACTIVE_WORKSTATION_PROFILE_ID } from "./constants";
import { parseJsonBody } from "./process-runtime";
import {
	stringBodyValue,
	traceIdFromRequest,
	workstationLeaseNotFound,
} from "./shared";

const WORKSTATION_SEAT_ROLES = new Set([
	"lead",
	"collaborator",
	"operator",
	"reviewer",
	"specialist",
]);

function parseJoinSeats(value: unknown): WorkstationJoinSeat[] {
	if (!Array.isArray(value)) return [];
	const seats: WorkstationJoinSeat[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.tediId !== "string" || !record.tediId) continue;
		const role =
			typeof record.role === "string" && WORKSTATION_SEAT_ROLES.has(record.role)
				? (record.role as WorkstationJoinSeat["role"])
				: undefined;
		seats.push({
			tediId: record.tediId,
			role,
			slug: typeof record.slug === "string" ? record.slug : undefined,
			permissionScopes: Array.isArray(record.permissionScopes)
				? record.permissionScopes.filter(
						(scope): scope is string => typeof scope === "string",
					)
				: undefined,
		});
	}
	return seats;
}

// Append participant seats without provisioning or touching the sandbox.
export async function joinWorkstation(c: Context<AppEnv>) {
	const body = await parseJsonBody(c);
	if (!body) return c.json({ ok: false, error: "Invalid JSON body" }, 400);
	const leaseId = typeof body.leaseId === "string" ? body.leaseId.trim() : "";
	if (!leaseId) {
		return c.json({ ok: false, error: "leaseId is required" }, 400);
	}
	const seats = parseJoinSeats(body.seats);
	if (seats.length === 0) {
		return c.json(
			{ ok: false, error: "seats must include at least one tediId" },
			400,
		);
	}
	if (!coreStoreReady(c.env)) {
		return c.json(
			{
				ok: false,
				leaseId,
				workstationPersistence: { status: "skipped" },
				error: "workstation persistence is not configured (DB unbound)",
				code: "workstation_persistence_unavailable",
				retryable: true,
			},
			503,
		);
	}
	try {
		const tediConfig = c.get("tediConfig");
		const joinContext: WorkstationJoinContext = {
			joinedBySlug: tediConfig.slug,
			joinedByTediId: tediConfig.id,
			kernelRunId: stringBodyValue(body, "kernelRunId"),
			traceBundleId: stringBodyValue(body, "traceBundleId"),
			traceId: traceIdFromRequest(c) ?? stringBodyValue(body, "traceId"),
			workItemId: stringBodyValue(body, "workItemId"),
		};
		const result = await joinWorkstationLease(
			c.env.API_SERVICE,
			coreDb(c.env),
			leaseId,
			seats,
			{
				expectedOrganizationId: tediConfig.organizationId,
				expectedProfileId: ACTIVE_WORKSTATION_PROFILE_ID,
				joinContext,
			},
		);
		if (!result.ok) {
			if (result.reason === "not_lease_lead") {
				return c.json(
					{
						ok: false,
						leaseId,
						reason: result.reason,
						error: "only the lead tedi may add workstation collaborators",
						leadTediId: result.leadTediId,
					},
					403,
				);
			}
			if (result.reason === "profile_mismatch") {
				return c.json(
					{
						ok: false,
						leaseId,
						reason: result.reason,
						error: `workstation lease ${leaseId} is not a workstation`,
						expectedProfileId: result.expectedProfileId,
						actualProfileId: result.actualProfileId,
					},
					400,
				);
			}
			return workstationLeaseNotFound(c);
		}
		return c.json({
			ok: true,
			leaseId,
			added: result.added,
			joinEvidence: {
				...joinContext,
				addedTediIds: result.added,
				leaseId,
			},
			workstation: result.bundle.workstation,
			workstationLease: result.bundle.workstationLease,
			workstationPersistence: { status: "persisted" },
		});
	} catch (error) {
		const message = errorMessage(error);
		console.warn("[workstation] join failed", message);
		return c.json(
			{
				ok: false,
				leaseId,
				error: message,
				workstationPersistence: { status: "failed", error: message },
			},
			500,
		);
	}
}
