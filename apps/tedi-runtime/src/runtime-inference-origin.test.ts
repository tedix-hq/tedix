import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { callWorkersAi } from "@tedix/workers-ai/transport";
import { workersAiClient } from "./workers-ai-client";
import {
	inferenceOriginHash,
	privateInferenceOriginGuard,
	readPrivateInferenceOrigin,
	requestInferenceOriginGuard,
	type NativeRootOrigin,
	type NativeSelectedOrigin,
} from "./runtime-inference-origin";

const owner = { orgId: "org", tediId: "tedi", objectId: "a".repeat(64) };
const input = JSON.stringify({ text: "private full input" });
const accepted = {
	owner,
	runId: "root-run",
	sessionKey: "session",
	principalId: "principal",
	inputHash: createHash("sha256").update(input).digest("hex"),
	requestHash: "b".repeat(64),
	generation: 3,
};
const recheck = () => {};

function nativeRoot(objectName: string, generation: number) {
	const root: NativeRootOrigin = {
		owner: { ...owner },
		objectName,
		className: "AgentTediDO",
		path: [],
		generation,
	};
	const selected: NativeSelectedOrigin = {
		owner: { ...owner },
		className: root.className,
		identityName: objectName,
		facetName: null,
		path: [],
		generation,
	};
	return { root, selected };
}

const originalRoot = "original-root";
function rootOrigin() {
	const { root, selected } = nativeRoot(originalRoot, accepted.generation);
	return {
		kind: "accepted_native" as const,
		root: { ...root, accepted },
		selected: { ...selected, accepted },
		operation: null,
		configurationHash: null,
	};
}

function unselected(objectName = originalRoot) {
	return {
		kind: "unselected_native" as const,
		...nativeRoot(objectName, 0),
		configurationHash: inferenceOriginHash({ model: "actual-config" }),
	};
}

const origin = rootOrigin();
const guard = privateInferenceOriginGuard(origin, recheck, input);
origin.root.owner.orgId = "caller-mutated";
const requestGuard = requestInferenceOriginGuard(guard);
const exposed = readPrivateInferenceOrigin(requestGuard)!;
exposed.root.objectName = "mutated-copy";
const captured = readPrivateInferenceOrigin(requestGuard)!;
assert.equal(captured.root.owner.orgId, owner.orgId);
assert.equal(captured.root.objectName, originalRoot);
assert.doesNotMatch(JSON.stringify(captured), /private full input/);
assert.throws(
	() =>
		privateInferenceOriginGuard(rootOrigin(), recheck, "changed full input"),
	/full input changed/,
);

const wrongRoot = rootOrigin();
wrongRoot.selected.identityName = "another-root";
assert.throws(
	() => privateInferenceOriginGuard(wrongRoot, recheck, input),
	/root custody/,
);
const otherOrg = rootOrigin();
otherOrg.selected.owner.orgId = "other";
assert.throws(
	() => privateInferenceOriginGuard(otherOrg, recheck, input),
	/native custody/,
);

const unclaimed = unselected();
const claimedRoot = { ...unclaimed.root, accepted };
assert.throws(
	() =>
		privateInferenceOriginGuard({ ...unclaimed, root: claimedRoot }, recheck),
	/cannot assert an accepted claim/,
);

const leafAccepted = {
	...accepted,
	owner: { ...owner, objectId: "c".repeat(64) },
	runId: "leaf-operation",
	generation: 9,
};
const leaf = {
	...rootOrigin(),
	selected: {
		owner: leafAccepted.owner,
		className: "ConversationFacet",
		identityName: "registered-path",
		facetName: "conversation",
		path: [
			{ className: "AgentTediDO", name: originalRoot },
			{ className: "ConversationFacet", name: "conversation" },
		],
		generation: leafAccepted.generation,
		accepted: leafAccepted,
	},
	operation: {
		parentRunId: accepted.runId,
		operationId: leafAccepted.runId,
		sessionKey: accepted.sessionKey,
		parentGeneration: accepted.generation,
	},
};
const leafGuard = privateInferenceOriginGuard(leaf, recheck, input);
assert.deepEqual(
	readPrivateInferenceOrigin(requestInferenceOriginGuard(leafGuard)),
	leaf,
);
const staleLeaf = structuredClone(leaf);
staleLeaf.selected.generation++;
assert.throws(
	() => privateInferenceOriginGuard(staleLeaf, recheck, input),
	/generation changed/,
);
const wrongPrincipal = structuredClone(leaf);
wrongPrincipal.selected.accepted.principalId = "another";
assert.throws(
	() => privateInferenceOriginGuard(wrongPrincipal, recheck, input),
	/principal/,
);
const samePhysical = structuredClone(leaf);
samePhysical.selected.owner = owner;
samePhysical.selected.accepted.owner = owner;
assert.throws(
	() => privateInferenceOriginGuard(samePhysical, recheck, input),
	/leaf custody/,
);

const admission = () =>
	Response.json({
		json: {
			allowed: true,
			settlementMode: "disabled",
			attributionVersion: 3,
			executionId: "12345678-1234-4123-8123-123456789abc",
			sendBefore: "2099-01-01T00:00:00.000Z",
			reservationId: null,
			expiresAt: null,
			estimatedCredits: null,
		},
	});
const sent: string[] = [];
const pending = new Map<string, () => void>();
const bothPending = Promise.withResolvers<void>();
const env = {
	AI: {
		run: async (_model: string, body: { messages: { content: string }[] }) => {
			sent.push(body.messages[0]!.content);
			return { response: "wire" };
		},
	},
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "gateway",
	SECRETS_MASTER_KEY: "fixture-signing-secret",
	TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
	API_SERVICE: {
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const envelope = JSON.parse(await new Request(input, init).text());
			const data = envelope.json ?? envelope;
			if (data.metadata.source !== "async-guard") {
				await new Promise<void>((resolve) => {
					pending.set(data.metadata.source, resolve);
					if (pending.size === 2) bothPending.resolve();
				});
			}
			return admission();
		},
	},
};
let activeA = true;
const a = privateInferenceOriginGuard(unselected(), () => {
	if (!activeA) throw new Error("original A canceled");
});
const b = privateInferenceOriginGuard(unselected("root-b"), recheck);
const invoke = (g: () => void, source: string) =>
	callWorkersAi(workersAiClient(env as never, g), "@cf/test", {
		messages: [{ role: "user", content: source }],
		attribution: { orgId: "org", tediId: "tedi", source },
	});
const asyncGuard = privateInferenceOriginGuard(unselected(), async () => {});
await assert.rejects(invoke(asyncGuard, "async-guard"), {
	phase: "before_dispatch",
	providerRequestSent: false,
});

const pa = invoke(a, "a");
const pb = invoke(b, "b");
await Promise.race([bothPending.promise, pa, pb]);
assert.equal(
	pending.size,
	2,
	"both requests must reach admission before release",
);
activeA = false;
pending.get("b")!();
await pb;
pending.get("a")!();
await assert.rejects(pa, {
	phase: "before_dispatch",
	providerRequestSent: false,
});
assert.deepEqual(sent, ["b"]);

// The cap starts at original capture, rather than the first request or retry.
{
	const savedNow = Date.now,
		time = savedNow();
	Date.now = () => time;
	try {
		const original = privateInferenceOriginGuard(unselected(), recheck);
		Date.now = () => time + 590_000;
		const clone = requestInferenceOriginGuard(original);
		const retryClone = requestInferenceOriginGuard(clone);
		Date.now = () => time + 600_000;
		assert.throws(() => requestInferenceOriginGuard(retryClone), {
			phase: "before_dispatch",
		});
	} finally {
		Date.now = savedNow;
	}
}
