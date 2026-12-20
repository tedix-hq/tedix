import {
	createWorkstationLease,
	createWorkstationSnapshot,
} from "@tedix/api-contract/schemas/workstation";
import { inboundTraceIdFromHeaders } from "@tedix/mcp-shared/trace-context";
import { strict as assert } from "node:assert";
import { operateComputerFiles, type WorkstationEnv } from "./workstation";
import {
	cancelWorkstationProcess,
	execWorkstation,
	readWorkstationProcess,
	startWorkstationProcess,
} from "./workstation-execution-tools";
import {
	readWorkstationStatus,
	releaseWorkstation,
	requestWorkstation,
} from "./workstation-lease-tools";

const identity = { orgId: "org-1", slug: "cto", tediId: "tedi-1" };
const cwd = "/home/tedi/workstation/repo";
const leaseTarget = {
	leaseId: "wl_server_issued",
	workstationId: "ws_server_issued",
};
const scope = {
	workItemId: "work-item-1",
	kernelRunId: "kernel-run-1",
	executionId: "execution-1",
};
const seats = [
	{
		permissionScopes: [],
		role: "lead" as const,
		slug: "cto",
		tediId: "tedi-1",
	},
];
const provisioning = {
	organizationId: identity.orgId,
	profileId: "general" as const,
	seats,
	status: "provisioning" as const,
	workstationId: leaseTarget.workstationId,
};
const workstation = createWorkstationSnapshot(provisioning);
const lease = createWorkstationLease({
	...provisioning,
	leaseId: leaseTarget.leaseId,
	createdAt: "2026-09-18T00:00:00.000Z",
	workItemId: scope.workItemId,
	kernelRunId: scope.kernelRunId,
	metadata: { executionId: scope.executionId },
});
const receipt = {
	accepted: true,
	ok: true,
	ready: false,
	status: "provisioning",
	workstation,
	workstationLease: { ...lease, serverDiagnostic: "preserve" },
	workstationPersistence: { status: "persisted" },
	artifactRefs: ["r2://canonical-receipt"],
};

function service(
	fetch: (request: Request) => Promise<Response>,
): WorkstationEnv {
	return { TEDI_SERVICE: { fetch } as unknown as Fetcher };
}

function capture(payload: unknown, init?: ResponseInit) {
	const requests: Request[] = [];
	const env = service(async (request) => {
		requests.push(request);
		return Response.json(payload, init);
	});
	function take(route: string) {
		assert.equal(requests.length, 1, `expected one request for ${route}`);
		const request = requests.shift();
		assert.ok(request);
		assert.equal(request.method, "POST");
		assert.equal(request.url, `https://tedi/api/admin/workstation/${route}`);
		return request;
	}
	return { env, take };
}

function reply(payload: unknown, init?: ResponseInit): WorkstationEnv {
	return service(async () => Response.json(payload, init));
}

// Provision submits the requested scope and setup, then returns the server's
// pending receipt without granting seats from the caller's input.
{
	const { env, take } = capture(receipt, { status: 202 });
	const provision = {
		...scope,
		setupPlan: [{ kind: "bootstrap_readiness_probe" as const, cwd }],
	};
	assert.deepEqual(
		await requestWorkstation(
			{ ...env, TEDI_HOST_SUFFIX: "agents.example.com" },
			identity,
			{
				...provision,
				objective: "verify the checkout",
				seats: [{ tediId: "not-yet-joined" }],
			},
		),
		{ ...receipt, ...leaseTarget, profileId: "general" },
	);
	const request = take("provision");
	assert.deepEqual(await request.json(), {
		...provision,
		reason: "verify the checkout",
	});
	const { headers } = request;
	assert.equal(headers.get("X-Service-Binding"), "true");
	assert.equal(headers.get("X-Tedix-Workstation"), "true");
	assert.equal(headers.get("X-Tedix-Host"), "cto.agents.example.com");
	assert.equal(headers.get("X-Tedix-Tedi-Id"), "tedi-1");
	assert.equal(headers.get("X-Tedix-Org-Id"), "org-1");

	const status = capture({ ok: true, ready: false });
	assert.deepEqual(
		await readWorkstationStatus(
			{ ...status.env, ENVIRONMENT: "production" },
			identity,
			leaseTarget,
		),
		{
			ok: true,
			ready: false,
			...leaseTarget,
		},
	);
	assert.deepEqual(await status.take("status").json(), leaseTarget);

	const release = { ...leaseTarget, cwd, preserveChanges: true };
	await releaseWorkstation(status.env, identity, {
		...release,
		leaseId: ` ${release.leaseId} `,
	});
	assert.deepEqual(await status.take("release").json(), release);
}

// A malformed or misbound receipt must never be treated as an acquired lease.
{
	const [lead] = lease.participants;
	assert.ok(lead);
	const otherOrg = "other-org";
	const patches = {
		"not accepted": { accepted: false },
		"not persisted": { workstationPersistence: { status: "scheduled" } },
		"invalid workstation": { workstation: { id: workstation.id } },
		"invalid lease": { workstationLease: { ...lease, status: "suspended" } },
		"blank lease ID": {
			workstationLease: {
				...lease,
				id: " ",
				participants: [{ ...lead, leaseId: " " }],
			},
		},
		"blank workstation ID": {
			workstation: { ...workstation, id: " " },
			workstationLease: { ...lease, workstationId: " " },
		},
		"unrelated workstation": {
			workstationLease: { ...lease, workstationId: "other" },
		},
		"lease and workstation in different organizations": {
			workstation: { ...workstation, organizationId: otherOrg },
		},
		"both records in another organization": {
			workstation: { ...workstation, organizationId: otherOrg },
			workstationLease: {
				...lease,
				organizationId: otherOrg,
				participants: [{ ...lead, organizationId: otherOrg }],
			},
		},
		"conflicting root lease ID": { leaseId: "other" },
		"conflicting root workstation ID": { workstationId: "other" },
		"wrong work item": {
			workstationLease: { ...lease, workItemId: "other-work" },
		},
		"wrong run": { workstationLease: { ...lease, kernelRunId: "other-run" } },
		"wrong generation": {
			workstationLease: { ...lease, metadata: { executionId: "other" } },
		},
		"wrong lead seat": {
			workstation: {
				...workstation,
				seats: [{ ...seats[0], tediId: "other-tedi" }],
			},
		},
	};
	const participantPatches = {
		"wrong participant tedi": { tediId: "other-tedi" },
		"participant is not lead": { role: "collaborator" },
		"participant in another lease": { leaseId: "other-lease" },
		"participant in another organization": { organizationId: otherOrg },
		"participant has left": { leftAt: "2026-09-18T01:00:00Z" },
	};
	const invalidReceipts = {
		...patches,
		...Object.fromEntries(
			Object.entries(participantPatches).map(([name, patch]) => [
				name,
				{
					workstationLease: { ...lease, participants: [{ ...lead, ...patch }] },
				},
			]),
		),
	};
	for (const [name, patch] of Object.entries(invalidReceipts)) {
		const payload = { ...receipt, ...patch };
		const result = (await requestWorkstation(
			reply(payload, { status: 202 }),
			identity,
			scope,
		)) as Record<string, unknown>;
		assert.match(
			String(result.error),
			/outcome is unknown.*Do not reprovision/,
			name,
		);
		assert.deepEqual(
			result,
			{ ok: false, accepted: false, error: result.error, body: payload },
			name,
		);
	}

	const failure = {
		ok: false,
		accepted: false,
		error: "persistence failed",
		workstationPersistence: { status: "failed", error: "D1 unavailable" },
		artifactRefs: ["r2://failure"],
	};
	assert.deepEqual(await requestWorkstation(reply(failure), identity), failure);
	assert.deepEqual(await requestWorkstation({}, identity), {
		ok: false,
		error: "TEDI_SERVICE binding is not configured",
	});
}

// Exercise each process route through the caller-facing tool. Trace context and
// lease/session selectors must survive transport; provenance is a private header.
{
	const selection = {
		...leaseTarget,
		workItemId: scope.workItemId,
		kernelRunId: scope.kernelRunId,
		participantId: "participant-devops",
		sessionId: "session-tests",
		sessionKind: "test-runner" as const,
		traceBundleId: "trace-bundle-1",
		traceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	};
	const process = { ...selection, processId: "test-run" };
	const start = {
		...process,
		command: "bun run test:run",
		cwd,
		kind: "tests" as const,
		operationLock: "package_install" as const,
		timeoutMs: 90_000,
	};
	const { env, take } = capture({ ok: true });
	const provenanceHeader = "X-Tedix-Workstation-Conversation-Id";
	await startWorkstationProcess(env, identity, start);
	assert.equal(take("process/start").headers.get(provenanceHeader), null);

	await startWorkstationProcess(env, identity, start, {
		conversationProvenance: {
			conversationId: "cto:home-child",
			runId: scope.kernelRunId,
		},
	});
	const request = take("process/start");
	assert.deepEqual(await request.json(), start);
	const { headers } = request;
	assert.equal(headers.get(provenanceHeader), "cto:home-child");
	assert.equal(headers.get("X-Tedix-Workstation-Run-Id"), scope.kernelRunId);
	assert.equal(inboundTraceIdFromHeaders(headers), selection.traceId);

	const read = { ...process, tailBytes: 8192 };
	await readWorkstationProcess(env, identity, read);
	assert.deepEqual(await take("process/status").json(), read);
	await cancelWorkstationProcess(env, identity, process);
	assert.deepEqual(await take("process/cancel").json(), process);

	const exec = {
		...selection,
		command: "git status --short",
		cwd,
		operationLock: "branch_push" as const,
		timeoutMs: 30_000,
	};
	await execWorkstation(env, identity, { ...exec, profileId: "general" });
	assert.deepEqual(await take("exec").json(), exec);
}

// Timeout returns a polling marker for process callers and a blocked readiness
// receipt for provision. An explicit cancel must not look like a detach.
{
	const stalled = service(
		(request) =>
			new Promise<Response>((_, reject) => {
				request.signal.addEventListener(
					"abort",
					() => reject(new DOMException("Aborted", "AbortError")),
					{ once: true },
				);
			}),
	);
	const result = (await requestWorkstation(stalled, identity, {
		timeoutMs: 1,
	})) as Record<string, unknown>;
	assert.equal(result.ok, false);
	assert.equal(result.ready, false);
	assert.equal(result.leaseId, undefined);
	assert.equal(result.workstationLease, undefined);
	assert.equal(result.workstationId, undefined);
	assert.equal(result.workstation, undefined);
	assert.deepEqual(result.readiness, {
		toolsReady: false,
		secretsReady: false,
		repoReady: false,
		depsReady: false,
	});
	assert.equal(
		(result.bootstrap as { nextAction: string }).nextAction,
		"open_computer",
	);
	assert.deepEqual(
		await startWorkstationProcess(
			stalled,
			identity,
			{ command: "bun run type-check" },
			{ timeoutMs: 1 },
		),
		{
			ok: false,
			error: "workstation process/start timed out after 1ms",
			requestTimedOut: true,
			waitedMs: 1,
			profileId: "general",
		},
	);
	const controller = new AbortController();
	const cancelled = execWorkstation(
		stalled,
		identity,
		{ command: "echo hi" },
		{ signal: controller.signal },
	);
	controller.abort();
	assert.deepEqual(await cancelled, {
		ok: false,
		error: "workstation exec cancelled by caller",
		profileId: "general",
	});
}

// The tail of both streams must survive the model's overall output budget.
{
	const longStdout = "setup output\n".repeat(1_600) + "last test";
	const longStderr = "compiler diagnostic\n".repeat(420) + "last error";
	const structured = { ok: false, exitCode: 1, sessionId: "session-shell-1" };
	const result = (await execWorkstation(
		reply({
			...structured,
			stdout: `first test\n${longStdout}`,
			stderr: `first error\n${longStderr}`,
		}),
		identity,
		{ command: "bun run test:run" },
	)) as { stdout: string; stderr: string };
	const { stdout, stderr, ...metadata } = result;
	assert.deepEqual(metadata, { ...structured, profileId: "general" });
	assert.match(
		stdout,
		/^\[Truncated:.*durable workstation job receipt.*\]\nsetup output\n/,
	);
	assert.match(stdout, /last test\n\[Exit code: 1\]$/);
	assert.doesNotMatch(stdout, /first test/);
	assert.match(stderr, /^\[Truncated:.*\]\ncompiler diagnostic\n/);
	assert.match(stderr, /last error$/);
	assert.doesNotMatch(stderr, /first error/);
	assert.ok(
		stderr.length < longStderr.length,
		"stderr must truncate below stdout's budget",
	);
	assert.ok(JSON.stringify(result, null, 2).length <= 24_000);
}

// File denials expose stable reason codes without leaking upstream identifiers or
// text. A malformed lookalike must take the generic redacted path.
{
	const input = { ...leaseTarget, path: "proof.txt", operation: "read_file" };
	const denied = { status: 403, statusText: "private status text" };
	const payload = {
		error: "workstation lease wl_private is not in this organization",
	};
	const { env, take } = capture(payload, denied);
	assert.deepEqual(await operateComputerFiles(env, identity, input), {
		ok: false,
		status: 403,
		error: "workstation_files_denied:org_mismatch (HTTP 403)",
	});
	assert.deepEqual(await take("files").json(), input);
	assert.deepEqual(await requestWorkstation(reply(payload, denied), identity), {
		ok: false,
		status: 403,
		error: "private status text",
		body: payload,
	});

	const unknownDenials = [
		service(async () => new Response("private body", denied)),
		reply({ error: `${payload.error}\nprivate body` }, denied),
	];
	for (const env of unknownDenials) {
		assert.deepEqual(await operateComputerFiles(env, identity, input), {
			ok: false,
			status: 403,
			error: "workstation_files_denied:forbidden_unknown (HTTP 403)",
		});
	}

	const failure = {
		ok: false,
		error: "checkout unavailable",
		executionId: "checkout-1",
	};
	for (const status of [400, 502]) {
		assert.deepEqual(
			await operateComputerFiles(reply(failure, { status }), identity, input),
			{ ...failure, status, body: failure },
		);
	}
}
