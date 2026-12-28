import "@tedix/db/test/register-mocked-d1-client";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	fakeDb: {},
	getAttempt: vi.fn(),
	getLease: vi.fn(),
	getOrganization: vi.fn(),
	getTedi: vi.fn(),
}));

vi.mock("@tedix/db/client", () => ({
	createDbClient: () => mocks.fakeDb,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.getOrganization,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.getTedi,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt: mocks.getAttempt,
}));
vi.mock("@tedix/db/queries/workstation-lease-bundle", () => ({
	getWorkstationLeaseBundle: mocks.getLease,
}));

import { githubCredentialAuthority } from "./github-credential-authority";

const BODY = {
	attemptId: "attempt_test",
	installationId: 987,
	leaseId: "lease_test",
	organizationId: "org_test",
	repository: "tedix/tedix",
	repositoryId: 123,
	tediId: "tedi_test",
	workItemId: "work_test",
	workstationId: "ws_test",
};

function request(body: unknown = BODY) {
	return new Request("https://tedi/internal/workstation/github/authorize", {
		body: JSON.stringify(body),
		headers: {
			"Content-Type": "application/json",
			"X-Service-Binding": "true",
		},
		method: "POST",
	});
}

describe("GitHub credential authority", () => {
	beforeEach(() => {
		mocks.getAttempt.mockReset().mockResolvedValue({ id: "attempt_test" });
		mocks.getOrganization.mockReset().mockResolvedValue({
			id: "org_test",
			metadata: {
				githubWorkstationCredentials: {
					enabled: true,
					allowedInstallationIds: [987],
				},
			},
		});
		mocks.getTedi.mockReset().mockResolvedValue({
			id: "tedi_test",
			repoConfig: {
				branch: "main",
				githubAppEnabled: true,
				githubInstallationId: 987,
				githubRepositoryId: 123,
				repoUrl: "https://github.com/tedix/tedix.git",
			},
			retiredAt: null,
			status: "active",
		});
		mocks.getLease.mockReset().mockResolvedValue({
			workstation: { id: "ws_test" },
			workstationLease: {
				attemptId: "attempt_test",
				orgId: "org_test",
				participants: [{ status: "active", tediId: "tedi_test" }],
				status: "active",
				workItemId: "work_test",
				workstationId: "ws_test",
			},
		});
	});

	it("authorizes only the exact live lease, attempt fence, and repository IDs", async () => {
		const response = await githubCredentialAuthority.request(
			request(),
			undefined,
			{
				CORE_DATABASE_URL: "postgres://unused/tedix",
				ENVIRONMENT: "test",
			} as never,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			authorized: true,
			installationId: 987,
			repositoryId: 123,
		});
		expect(mocks.getAttempt).toHaveBeenCalledWith(mocks.fakeDb, {
			attemptId: "attempt_test",
			executor: { id: "tedi_test", type: "tedi" },
			orgId: "org_test",
			workItemId: "work_test",
		});
	});

	// The cloud computer reaches GitHub only through the egress broker, which
	// asks this route before it adds write access. This stands in for the
	// broker in front of disposable repositories, so the real Git binary shows
	// what a tedi gets when it skips every script and hook in its computer.
	it("refuses a real git push --no-verify to the repository only a runner may publish to", async () => {
		const root = mkdtempSync(join(tmpdir(), "tedix-authority-push-"));
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, {
				cwd,
				encoding: "utf8",
				env: {
					...process.env,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_TERMINAL_PROMPT: "0",
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
		const repositories = ["tedix-hq/tedix", "tedix/other"];
		for (const name of repositories) {
			git(root, "init", "--bare", "--initial-branch=main", `${name}.git`);
			git(join(root, `${name}.git`), "config", "http.receivepack", "true");
		}
		const server = createServer((incoming, outgoing) => {
			const chunks: Buffer[] = [];
			incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
			incoming.on("end", async () => {
				const url = new URL(incoming.url ?? "/", "http://broker");
				const repository = repositories.find((name) =>
					url.pathname.startsWith(`/${name}.git/`),
				);
				// The broker's own rule for what counts as a push.
				const intent =
					url.searchParams.get("service") === "git-receive-pack" ||
					url.pathname.endsWith("/git-receive-pack")
						? "push"
						: "fetch";
				mocks.getTedi.mockResolvedValue({
					id: "tedi_test",
					repoConfig: {
						branch: "main",
						githubAppEnabled: true,
						githubInstallationId: 987,
						githubRepositoryId: 123,
						repoUrl: `https://github.com/${repository}.git`,
					},
					retiredAt: null,
					status: "active",
				});
				const decision = await githubCredentialAuthority.request(
					request({ ...BODY, intent, repository }),
					undefined,
					{
						CORE_DATABASE_URL: "postgres://unused/tedix",
						ENVIRONMENT: "test",
					} as never,
				);
				if (!repository || decision.status !== 200) {
					outgoing.writeHead(403).end();
					return;
				}
				const backend = spawn("git", ["http-backend"], {
					env: {
						...process.env,
						CONTENT_TYPE: incoming.headers["content-type"] ?? "",
						GIT_HTTP_EXPORT_ALL: "1",
						GIT_PROJECT_ROOT: root,
						HTTP_CONTENT_ENCODING: incoming.headers["content-encoding"] ?? "",
						PATH_INFO: url.pathname,
						QUERY_STRING: url.search.slice(1),
						REMOTE_USER: "broker",
						REQUEST_METHOD: incoming.method ?? "GET",
					},
				});
				const output: Buffer[] = [];
				backend.stdout.on("data", (chunk: Buffer) => output.push(chunk));
				backend.on("close", () => {
					const all = Buffer.concat(output);
					const end = all.indexOf("\r\n\r\n");
					const headers = all.subarray(0, end).toString().split("\r\n");
					const status = headers
						.find((line) => line.startsWith("Status:"))
						?.split(" ")[1];
					outgoing.statusCode = Number(status ?? 200);
					for (const line of headers) {
						const at = line.indexOf(":");
						if (!line.startsWith("Status:"))
							outgoing.setHeader(line.slice(0, at), line.slice(at + 1).trim());
					}
					outgoing.end(all.subarray(end + 4));
				});
				backend.stdin.end(Buffer.concat(chunks));
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		try {
			const work = join(root, "work");
			git(root, "init", "--initial-branch=main", work);
			writeFileSync(join(work, "note.txt"), "fictional change\n");
			git(work, "add", "note.txt");
			git(
				work,
				"-c",
				"user.name=Fictional Tedi",
				"-c",
				"user.email=tedi@example.test",
				"commit",
				"-m",
				"Fictional change",
			);
			// Asynchronous: the stand-in broker answers from this same process.
			const remote = (...args: string[]) =>
				promisify(execFile)("git", args, {
					cwd: work,
					env: {
						...process.env,
						GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_CONFIG_NOSYSTEM: "1",
						GIT_TERMINAL_PROMPT: "0",
					},
					timeout: 20_000,
				});
			const push = (name: string) =>
				remote("push", "--no-verify", `${origin}/${name}.git`, "HEAD:main");
			const main = (name: string) =>
				git(join(root, `${name}.git`), "branch", "--list", "main").trim();

			// The stand-in does let an allowed push through.
			await push("tedix/other");
			expect(main("tedix/other")).toContain("main");

			await expect(push("tedix-hq/tedix")).rejects.toThrow(/403/);
			expect(main("tedix-hq/tedix")).toBe("");
			// Reading it stays allowed.
			await remote("ls-remote", `${origin}/tedix-hq/tedix.git`);
		} finally {
			await new Promise((resolve) => server.close(resolve));
			rmSync(root, { force: true, recursive: true });
		}
	});

	it.each([
		["null", null, "invalid_request"],
		["a string", "invalid", "invalid_request"],
		["an array", [], "invalid_request"],
		["missing leaseId", { ...BODY, leaseId: undefined }, "correlation_missing"],
	])("rejects a malformed request body (%s)", async (_label, body, reason) => {
		const response = await githubCredentialAuthority.request(
			request(body),
			undefined,
			{
				CORE_DATABASE_URL: "postgres://unused/tedix",
				ENVIRONMENT: "test",
			} as never,
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ authorized: false, reason });
	});

	it("fails closed when the admitted attempt fence is no longer authoritative", async () => {
		mocks.getAttempt.mockRejectedValue(new Error("stale fence"));
		const response = await githubCredentialAuthority.request(
			request(),
			undefined,
			{
				CORE_DATABASE_URL: "postgres://unused/tedix",
				ENVIRONMENT: "test",
			} as never,
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			authorized: false,
			reason: "attempt_not_authoritative",
		});
	});

	it.each([
		["organization", { enabled: false }, "organization_disabled"],
		[
			"unverified installation (none recorded)",
			{ enabled: true },
			"installation_not_verified",
		],
		[
			"unverified installation (another organization's)",
			{ enabled: true, allowedInstallationIds: [555] },
			"installation_not_verified",
		],
		[
			"installation",
			{
				enabled: true,
				allowedInstallationIds: [987],
				disabledInstallationIds: [987],
			},
			"installation_disabled",
		],
		[
			"repository",
			{
				enabled: true,
				allowedInstallationIds: [987],
				disabledRepositoryIds: [123],
			},
			"repository_disabled",
		],
	] as const)(
		"enforces the %s kill control",
		async (_label, controls, reason) => {
			mocks.getOrganization.mockResolvedValue({
				id: "org_test",
				metadata: { githubWorkstationCredentials: controls },
			});
			const response = await githubCredentialAuthority.request(
				request(),
				undefined,
				{
					CORE_DATABASE_URL: "postgres://unused/tedix",
					ENVIRONMENT: "test",
				} as never,
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				authorized: false,
				reason,
			});
		},
	);
});
