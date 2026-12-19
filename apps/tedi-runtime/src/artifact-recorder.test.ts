import assert from "node:assert/strict";
import type { RecordArtifactInput } from "@tedix/api-contract/schemas/cognitive-runtime-artifacts";
import { recordDeliverableArtifact } from "./deliverable-artifact-recorder";
import { turnSummaryArtifactId } from "./turn-summary-artifact-id";
import {
	recordTurnSummaryArtifact,
	type TurnSummaryArtifactInput,
} from "./turn-summary-artifact-recorder";
import {
	recordWorkstationProcessArtifactRefs,
	resolveWorkstationProcessArtifactRunId,
	trustedExistingWorkstationArtifactIds,
	trustedPersistedWorkstationArtifactIds,
} from "./workstation-process-artifact-recorder";

function captureArtifacts(publishedUri?: string) {
	const records: RecordArtifactInput[] = [];
	const platform = {
		recordArtifact: async (input: RecordArtifactInput) => {
			records.push(input);
			return publishedUri ? { artifact: { uri: publishedUri } } : undefined;
		},
	} as TurnSummaryArtifactInput["platform"];
	return { platform, records };
}

const turn = {
	tediId: "echo",
	conversationId: "conversation-1",
	runId: "isolate-run-turn-1",
	turnId: "turn-1",
	observerSummary: {
		observations: [{ content: "user asked for a smoke test" }],
		currentTasks: ["record the turn summary"],
		suggestedResponse: "COLD_SMOKE_OK",
	},
	userText: "Reply with exactly: COLD_SMOKE_OK",
	assistantText: "COLD_SMOKE_OK",
};

// The trace bundle references the same private claim that captures the turn.
{
	const { platform, records } = captureArtifacts();
	const artifactId = await recordTurnSummaryArtifact({ ...turn, platform });

	assert.equal(artifactId, turnSummaryArtifactId(turn.runId));
	assert.notEqual(artifactId, `${turn.runId}:artifact:turn_summary`);
	assert.equal(records.length, 1);
	const [record] = records;
	assert.ok(typeof record?.content === "string");
	assert.equal(record.id, artifactId);
	assert.equal(record.conversationId, turn.conversationId);
	assert.equal(record.accessClassification, "runtime_private");
	assert.equal(record.metadata?.subKind, "turn_summary");
	assert.deepEqual(JSON.parse(record.content), {
		turn: {
			turnId: turn.turnId,
			user: turn.userText,
			assistant: turn.assistantText,
		},
		...turn.observerSummary,
	});
}

// A deadline after dispatch rejects the write; a retry after expiry must not write.
{
	const controller = new AbortController();
	const { platform, records } = captureArtifacts();
	const recordArtifact = platform.recordArtifact;
	platform.recordArtifact = async (...args) => {
		const result = await recordArtifact(...args);
		controller.abort(new Error("learning deadline"));
		return result;
	};
	const input = { ...turn, platform, signal: controller.signal };
	await assert.rejects(recordTurnSummaryArtifact(input), /learning deadline/);
	await assert.rejects(recordTurnSummaryArtifact(input), /learning deadline/);
	assert.equal(records.length, 1);
}

{
	const uri = "r2://test-tedi-artifacts/deliverable/report.md";
	const { platform, records } = captureArtifacts(uri);
	const content = "# Weekly report\n\nCafé";
	const result = await recordDeliverableArtifact({
		platform,
		tediId: "echo",
		conversationId: "conversation-1",
		runId: "run-7",
		name: "report.md",
		content,
	});

	assert.equal(result.ok, true);
	assert.equal(result.uri, uri);
	assert.equal(result.artifactId, "run-7:artifact:v2:deliverable:report.md");
	const [record] = records;
	assert.ok(record && records.length === 1, "records exactly one deliverable");
	assert.equal(record.id, result.artifactId);
	assert.equal(record.kind, "document");
	assert.equal(record.accessClassification, "runtime_private");
	assert.equal(record.content, content);
	assert.equal(record.sizeBytes, Buffer.byteLength(content));
}

// Keep untrusted names inside the artifact directory, even without a published URI.
{
	const { platform, records } = captureArtifacts();
	const result = await recordDeliverableArtifact({
		platform,
		tediId: "echo",
		name: "../drafts/report.md",
		content: "draft",
		kind: "not-a-real-kind",
	});
	assert.equal(result.ok, true);
	assert.equal(result.uri, undefined);
	assert.equal(result.name, "report.md");
	assert.equal(records[0]?.name, result.name);
	assert.equal(records[0]?.kind, "document");
}

const activeRunId = "later-active-run";
assert.equal(
	resolveWorkstationProcessArtifactRunId({
		activeRunId,
		evidenceKernelRunId: "evidence-run",
		inputWorkItemId: "direct-work",
		inputKernelRunId: "process-run",
	}),
	"process-run",
);
assert.equal(
	resolveWorkstationProcessArtifactRunId({
		activeRunId,
		evidenceKernelRunId: "evidence-run",
		inputWorkItemId: "direct-work",
	}),
	"work-item:direct-work",
);
assert.equal(
	resolveWorkstationProcessArtifactRunId({
		activeRunId,
		evidenceWorkItemId: "persisted-work",
	}),
	"work-item:persisted-work",
);
assert.equal(
	resolveWorkstationProcessArtifactRunId({ activeRunId }),
	activeRunId,
);

const workstation = {
	tediId: "cto",
	conversationId: "cto:agent:main:delegation-1",
	runId: "child-run",
	processId: "job",
};
const prefix = "child-run:artifact:workstation_process:job";
const evidenceId = `${prefix}:evidence`;
const stdoutId = `${prefix}:stdout`;
const stderrId = `${prefix}:stderr`;
const evidenceUri = "r2://test-tedi-artifacts/process/evidence.json";
const stdoutUri = "r2://test-tedi-artifacts/process/stdout.log";
const stderrUri = "r2://test-tedi-artifacts/process/stderr.log";
const sourceRefs = [evidenceUri, stdoutUri, stderrUri];

{
	const { platform, records } = captureArtifacts();
	const result = await recordWorkstationProcessArtifactRefs({
		...workstation,
		platform,
		artifactRefs: sourceRefs,
		evidence: { workItemId: "work-1", exitCode: 0 },
		traceBundleId: "trace-1",
	});
	assert.deepEqual(result.artifactIds, [evidenceId, stdoutId, stderrId]);
	assert.deepEqual(
		records.map(({ id, uri, conversationId }) => [id, uri, conversationId]),
		[
			[evidenceId, evidenceUri, workstation.conversationId],
			[stdoutId, stdoutUri, workstation.conversationId],
			[stderrId, stderrUri, workstation.conversationId],
		],
	);
	assert.equal(records[0]?.metadata?.workItemId, "work-1");
	assert.equal(records[0]?.metadata?.exitCode, 0);
	assert.equal(records[0]?.metadata?.traceBundleId, "trace-1");
}

// A terminal read may contain aliases, but only authoritative readback can
// suppress repair, and only for an alias with a matching source object.
{
	const { platform, records } = captureArtifacts();
	const artifactRefs = [
		...sourceRefs,
		"",
		stdoutUri,
		`artifact://${evidenceId}`,
		`artifact://${prefix}:missing`,
	];
	const readback = {
		...workstation,
		artifactRefs,
		persistence: { status: "skipped", reason: "evidence_already_persisted" },
	};
	assert.deepEqual(
		trustedPersistedWorkstationArtifactIds({
			...readback,
			persistedEvidenceReadback: false,
		}),
		[],
	);
	const persistedArtifactIds = trustedPersistedWorkstationArtifactIds({
		...readback,
		persistedEvidenceReadback: true,
	});
	assert.deepEqual(persistedArtifactIds, [evidenceId]);

	const result = await recordWorkstationProcessArtifactRefs({
		...workstation,
		platform,
		artifactRefs,
		persistedArtifactIds,
	});
	assert.deepEqual(result.artifactIds, [evidenceId, stdoutId, stderrId]);
	assert.deepEqual(
		records.map(({ id }) => id),
		[stdoutId, stderrId],
	);
}

assert.deepEqual(
	trustedExistingWorkstationArtifactIds({
		...workstation,
		artifactRefs: sourceRefs,
		persistence: {
			status: "failed",
			artifactIds: [
				evidenceId,
				"other-run:artifact:workstation_process:job:stdout",
			],
		},
	}),
	[evidenceId],
	"partial repair must not trust a claim from another run",
);

{
	const { platform, records } = captureArtifacts();
	const result = await recordWorkstationProcessArtifactRefs({
		...workstation,
		platform,
		conversationId: "",
		artifactRefs: sourceRefs,
	});
	assert.deepEqual(result.artifactIds, []);
	assert.deepEqual(records, [], "detached reads cannot create unowned claims");
}
