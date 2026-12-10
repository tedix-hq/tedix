import { describe, expect, it, vi } from "vite-plus/test";
import type {
	SignedTaskApproval,
	TaskApproval,
	TaskReceipt,
	TaskResult,
} from "../schemas/task-contract";
import {
	digestTaskPayload,
	executeTaskContract,
	exportWorkTaskContract,
	serializeTaskPayload,
	type TaskContractServices,
} from "./task-contract";

async function sign<T>(payload: T, keyId: string, privateKey: CryptoKey) {
	const signature = await crypto.subtle.sign(
		"Ed25519",
		privateKey,
		new TextEncoder().encode(serializeTaskPayload(payload)),
	);
	return {
		payload,
		signature: {
			keyId,
			value: btoa(String.fromCharCode(...new Uint8Array(signature))),
		},
	};
}

async function fixture() {
	const orgId = "00000000-0000-4000-8000-000000000001";
	const work = {
		id: "00000000-0000-4000-8000-000000000002",
		orgId,
		version: 3,
		title: "Review a report",
		description:
			"Acceptance:\n- [ ] Report has sources\n- [x] Total reconciles",
		disposition: "accepted" as const,
		acceptanceContract: {
			version: 1 as const,
			doneLooksLike: "A sourced, reconciled report",
		},
		requiredCapabilities: ["report_read"],
		requiredAuthorities: ["report_release"],
	};
	const contract = exportWorkTaskContract({
		work,
		contractId: "00000000-0000-4000-8000-000000000003",
		nonce: "00000000-0000-4000-8000-000000000004",
		resources: ["reports/inbox"],
		terms: {
			version: 2,
			goal: "A sourced, reconciled report",
			successCriterion: [{ path: ["reconciled"], equals: true }],
			budget: { maxTokens: 1000, maxCostUsd: 0.5 },
			remainingDepth: 2,
			errorAllowance: 1,
			returnFormat: {
				type: "object",
				properties: { reconciled: { type: "boolean" } },
				required: ["reconciled"],
				additionalProperties: false,
			},
			deadline: "2026-12-01T01:00:00.000Z",
		},
		humanGates: [{ id: "report_release", approverId: "report-owner" }],
		execution: {
			runtimeId: "external-hierarchy",
			spiffeId: "spiffe://example.test/runtime/report",
			modelCalls: "external_gateway",
		},
		expiresAt: "2026-12-01T01:00:00.000Z",
	});
	const runtimeKeys = await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	]);
	const approvalKeys = await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	]);
	const contractDigest = await digestTaskPayload(contract);
	const approval: SignedTaskApproval = await sign<TaskApproval>(
		{
			orgId,
			contractDigest,
			gateId: "report_release",
			approverId: "report-owner",
			actorType: "human",
			decision: "approved",
			reference: "approval:report-release:1",
			expiresAt: "2026-12-01T01:00:00.000Z",
		},
		"human-key",
		approvalKeys.privateKey,
	);
	const payload: TaskResult = {
		returnedValue: {
			output: { reconciled: true },
			usage: { tokens: 100, costUsd: 0.1 },
			errors: 0,
		},
		orgId,
		contractDigest,
		contractId: contract.contractId,
		nonce: contract.nonce,
		runId: "external-run-1",
		runtimeId: contract.execution.runtimeId,
		spiffeId: contract.execution.spiffeId,
		claims: ["All checks passed"],
		evidenceRefs: ["https://runtime.example.test/runs/1/evidence"],
	};
	const result = await sign(payload, "runtime-key", runtimeKeys.privateKey);
	const receipts = new Map<string, TaskReceipt>();
	const services: TaskContractServices = {
		orgId,
		runtime: {
			...contract.execution,
			keys: new Map([["runtime-key", runtimeKeys.publicKey]]),
		},
		approvalKeys: new Map([["human-key", approvalKeys.publicKey]]),
		store: {
			get: vi.fn(async (tenant, id) =>
				structuredClone(receipts.get(`${tenant}:${id}`) ?? null),
			),
			insertOnce: vi.fn(async (receipt) => {
				const key = `${receipt.orgId}:${receipt.contractId}`;
				if (!receipts.has(key)) receipts.set(key, structuredClone(receipt));
				return structuredClone(receipts.get(key)!);
			}),
		},
		assertActive: vi.fn(async () => {}),
		assertApproval: vi.fn(async () => {}),
		verify: vi.fn(async () => [
			{
				checkId: "check-1",
				passed: true,
				evidenceRefs: ["verifier:source-readback"],
			},
			{
				checkId: "check-2",
				passed: false,
				evidenceRefs: ["verifier:total-mismatch"],
			},
		]),
		now: () => new Date("2026-12-01T00:00:00.000Z"),
	};
	const gateway = { execute: vi.fn(async () => structuredClone(result)) };
	const input = { contract, approvals: [approval], services, gateway };
	return { input, receipts };
}

describe("Work Task Contract adapter", () => {
	it("makes sequential and concurrent retries idempotent, including a new adapter process using the same store", async () => {
		const { input, receipts } = await fixture();
		const [first, concurrent] = await Promise.all([
			executeTaskContract(input),
			executeTaskContract(input),
		]);
		expect(concurrent).toEqual(first);
		const retried = await executeTaskContract({
			...input,
			services: { ...input.services },
		});
		expect(retried).toEqual(first);
		expect(input.gateway.execute).toHaveBeenCalledTimes(2);
		expect(receipts.size).toBe(1);
	});

	it("rejects tenant mismatch, expired contracts and stale kernel admission before dispatch", async () => {
		const { input } = await fixture();
		await expect(
			executeTaskContract({
				...input,
				services: { ...input.services, orgId: "other" },
			}),
		).rejects.toThrow("tenant mismatch");
		await expect(
			executeTaskContract({
				...input,
				contract: { ...input.contract, expiresAt: "2026-11-30T00:00:00.000Z" },
			}),
		).rejects.toThrow("expired");
		input.services.assertActive = async () => {
			throw new Error("Work version changed or cancelled");
		};
		await expect(executeTaskContract(input)).rejects.toThrow(
			"Work version changed or cancelled",
		);
		expect(input.gateway.execute).not.toHaveBeenCalled();
	});
});
