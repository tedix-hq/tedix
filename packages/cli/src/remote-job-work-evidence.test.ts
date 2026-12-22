import { describe, expect, it } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import type { ReadJson } from "./hooks/cli-json-read";
import { RemoteJobRecordSchema } from "./remote-job";
import { workRemoteJobEvidence } from "./remote-job-work-evidence";

function fixture(failure: "uncertain write" | "wrong attempt") {
	const scope = {
		workspace: "example",
		organization: "org_example",
		organizationId: randomUUID(),
		workItemId: randomUUID(),
		attemptId: randomUUID(),
		executorId: randomUUID(),
		agentSession: `codex:${randomUUID()}`,
		externalAgent: "example-agent",
		senderUserId: "fictional-owner",
		workUrl: "https://example.test/work/items/example",
	};
	const record = RemoteJobRecordSchema.parse({
		job: {
			organizationId: scope.organizationId,
			workItemId: scope.workItemId,
			attemptId: scope.attemptId,
			jobId: randomUUID(),
			senderUserId: scope.senderUserId,
			adapter: "instinct-email",
			recipient: "member@example.test",
			brief: "Controlled fixture",
		},
		digest: "fixture-job-digest",
		state: "sending",
	});
	const digest = createHash("sha256")
		.update(JSON.stringify(record))
		.digest("hex");
	const attempt = WorkAttemptSchema.parse({
		id: scope.attemptId,
		orgId: scope.organizationId,
		workItemId: scope.workItemId,
		executorType: "external_agent",
		executorId: scope.executorId,
		executorSessionId: randomUUID(),
		externalSessionKey: scope.agentSession,
		runtimeState: "running",
		outcome: null,
		runId: null,
		admissionId: randomUUID(),
		attemptNumber: 1,
		startedAt: new Date(Date.now() - 1000).toISOString(),
		heartbeatAt: new Date().toISOString(),
		expiresAt: new Date(Date.now() + 60000).toISOString(),
		finishedAt: null,
		summary: null,
		metadata: {},
	});
	let writes = 0;
	let metadataFile = "";
	const read: ReadJson = async (args) => {
		const argument = (flag: string) => args[args.indexOf(flag) + 1]!;
		expect(argument("--organization")).toBe(scope.organization);
		expect(argument("--workspace")).toBe(scope.workspace);
		if (args.includes("attempts")) return { data: [attempt], nextCursor: null };
		expect(args).toContain("submit-evidence");
		writes++;
		metadataFile = argument("--evidence-metadata").slice(1);
		const metadata = JSON.parse(readFileSync(metadataFile, "utf8"));
		expect(metadata.remoteJob).toEqual(record);
		expect(metadata.snapshotDigest).toBe(digest);
		if (failure === "uncertain write")
			throw new Error("ambiguous evidence write");
		return {
			id: randomUUID(),
			orgId: scope.organizationId,
			workItemId: scope.workItemId,
			attemptId: randomUUID(),
			claimKey: argument("--claim-key"),
			kind: "remote_job",
			uri: argument("--evidence"),
			digest: null,
			mediaType: null,
			label: argument("--evidence-label"),
			disposition: "pending",
			submittedByType: "external_agent",
			submittedById: scope.executorId,
			submittedBySessionId: attempt.executorSessionId,
			submittedAt: new Date().toISOString(),
			reviewedByType: null,
			reviewedById: null,
			reviewedBySessionId: null,
			reviewedAt: null,
			reviewReason: null,
			version: 1,
			metadata,
		};
	};
	return {
		record,
		digest,
		publisher: workRemoteJobEvidence(scope, read, {
			TEDIX_AGENT_SESSION: scope.agentSession,
			TEDIX_EXTERNAL_AGENT: scope.externalAgent,
		}),
		writes: () => writes,
		metadataFile: () => metadataFile,
	};
}

describe("remote job Work evidence", () => {
	it("never retries an uncertain evidence submission and removes its private buffer", async () => {
		const f = fixture("uncertain write");
		await expect(f.publisher.publish(f.record, f.digest)).rejects.toThrow(
			"ambiguous",
		);
		expect(f.writes()).toBe(1);
		expect(existsSync(f.metadataFile())).toBe(false);
	});
	it("rejects a receipt attached to a different Attempt", async () => {
		const f = fixture("wrong attempt");
		await expect(f.publisher.publish(f.record, f.digest)).rejects.toThrow(
			"receipt does not match",
		);
		expect(f.writes()).toBe(1);
	});
});
