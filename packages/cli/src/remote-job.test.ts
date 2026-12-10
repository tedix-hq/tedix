import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createInstinctEmailAdapter,
	type RemoteJob,
	type RemoteJobRecord,
} from "./remote-job";
import { fileRemoteJobStore } from "./remote-job-store";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});
function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "remote-job-test-"));
	directories.push(directory);
	const job: RemoteJob = {
		organizationId: "11111111-1111-4111-8111-111111111111",
		workItemId: "22222222-2222-4222-8222-222222222222",
		attemptId: "33333333-3333-4333-8333-333333333333",
		jobId: "44444444-4444-4444-8444-444444444444",
		senderUserId: "fictional-human",
		adapter: "instinct-email",
		recipient: "test@example.test",
		brief: "Return a controlled test result",
	};
	let sends = 0;
	const connection = {
		status: "available" as const,
		testMailbox: job.recipient,
		transport: {
			async sendJob() {
				sends++;
				return { providerJobId: "thread-1", proofRef: "test://sent-message-1" };
			},
		},
	};
	const store = fileRemoteJobStore(directory);
	const published: RemoteJobRecord[] = [];
	const evidence = {
		async publish(record: RemoteJobRecord) {
			published.push(record);
			return { id: randomUUID(), uri: "test://work-evidence" };
		},
	};
	return {
		directory,
		job,
		connection,
		store,
		evidence,
		published,
		sends: () => sends,
		adapter: createInstinctEmailAdapter(store, connection, evidence),
	};
}

describe("remote job adapters", () => {
	it("does not dispatch twice during concurrent send calls", async () => {
		const f = fixture();
		const results = await Promise.allSettled([
			f.adapter.sendJob(f.job),
			f.adapter.sendJob(f.job),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			results.filter((result) => result.status === "rejected"),
		).toHaveLength(1);
		expect(f.sends()).toBe(1);
	});
});
