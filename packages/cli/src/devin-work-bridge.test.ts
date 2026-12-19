import { expect, test } from "bun:test";
import {
	createDevinWorkBridge,
	type DevinWorkBinding,
} from "./devin-work-bridge";

const binding: DevinWorkBinding = {
	orgId: "11111111-1111-4111-8111-111111111111",
	workItemId: "22222222-2222-4222-8222-222222222222",
	workVersion: 2,
	attemptId: "33333333-3333-4333-8333-333333333333",
	executorId: "44444444-4444-4444-8444-444444444444",
	externalSessionKey: "devin:quiet-river",
};
function fixture() {
	const workItem = {
		id: binding.workItemId,
		orgId: binding.orgId,
		version: binding.workVersion,
		disposition: "accepted",
		title: "Read the widget",
		description: "Inspect its result.",
		projectId: "55555555-5555-4555-8555-555555555555",
		acceptanceContract: { version: 1, doneLooksLike: "Widget inspected." },
		metadata: { hostOnly: "not for the sandbox" },
	};
	const attempt = {
		id: binding.attemptId,
		orgId: binding.orgId,
		workItemId: binding.workItemId,
		executorType: "external_agent",
		executorId: binding.executorId,
		externalSessionKey: binding.externalSessionKey,
		runtimeState: "running",
		outcome: null as string | null,
		expiresAt: new Date(Date.now() + 300000).toISOString(),
		metadata: {
			dispatchVersion: binding.workVersion,
			hostOnly: "not for the sandbox",
		},
	};
	const comments: Record<string, unknown>[] = [];
	let reads = 0,
		writes = 0;
	const host = {
		async read() {
			reads++;
			return { workItem, attempt, comments };
		},
		async post(note: string) {
			writes++;
			const comment = {
				id: "saved-note",
				orgId: binding.orgId,
				workItemId: binding.workItemId,
				authorType: "external_agent",
				authorId: binding.executorId,
				body: note,
				metadata: { agentSession: binding.externalSessionKey },
				createdAt: new Date().toISOString(),
			};
			comments.push(comment);
			return comment;
		},
	};
	const bridge = createDevinWorkBridge(binding, host);
	const result = (scope = binding, outcome = "succeeded") =>
		`TEDIX_WORK_RESULT ${JSON.stringify({ binding: scope, outcome, note: "Widget inspected.\nEvidence: https://example.invalid/proof" })}`;
	return {
		bridge,
		host,
		workItem,
		attempt,
		comments,
		result,
		counts: () => ({ reads, writes }),
	};
}

test("a failed report can be read back but never becomes succeeded", async () => {
	const f = fixture();
	await f.bridge.context();
	const saved = await f.bridge.deliver(f.result(binding, "failed"));
	expect(
		(
			await f.bridge.verify(
				`TEDIX_WORK_VERIFIED ${JSON.stringify({ binding, commentId: saved.commentId, sha256: saved.sha256 })}`,
			)
		).outcome,
	).toBe("failed");
});

test("delivery reports when the posted comment is missing from the readback", async () => {
	const f = fixture();
	const read = f.host.read;
	f.host.read = async () => ({ ...(await read()), comments: [] });
	await f.bridge.context();
	await expect(f.bridge.deliver(f.result())).rejects.toThrow(
		/^Devin result readback did not find the posted comment$/,
	);
	expect(f.counts().writes).toBe(1);
});

test("uncertain writes and concurrent delivery are never replayed", async () => {
	const f = fixture();
	let writes = 0;
	f.host.post = async () => {
		writes++;
		throw new Error("response lost");
	};
	await f.bridge.context();
	const results = await Promise.allSettled([
		f.bridge.deliver(f.result()),
		f.bridge.deliver(f.result()),
	]);
	expect(results.every((result) => result.status === "rejected")).toBe(true);
	await expect(f.bridge.deliver(f.result())).rejects.toThrow(
		"already attempted",
	);
	expect(writes).toBe(1);
});

test("verification cannot change scope, acknowledge a different result or outlive admission", async () => {
	const f = fixture();
	await f.bridge.context();
	const saved = await f.bridge.deliver(f.result());
	const confirmation = {
		binding,
		commentId: saved.commentId,
		sha256: saved.sha256,
	};
	await expect(
		f.bridge.verify(
			`TEDIX_WORK_VERIFIED ${JSON.stringify({ ...confirmation, binding: { ...binding, externalSessionKey: "devin:other-session" } })}`,
		),
	).rejects.toThrow("scope denied");
	await expect(
		f.bridge.verify(
			`TEDIX_WORK_VERIFIED ${JSON.stringify({ ...confirmation, commentId: "other" })}`,
		),
	).rejects.toThrow("exact result");
	f.attempt.expiresAt = new Date(0).toISOString();
	await expect(
		f.bridge.verify(`TEDIX_WORK_VERIFIED ${JSON.stringify(confirmation)}`),
	).rejects.toThrow("no longer current");
});
