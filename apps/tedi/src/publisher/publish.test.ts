import { describe, expect, it, vi } from "vite-plus/test";
import { protectedPattern } from "../workstation/push-publication";
import { type Candidate, refuseCandidate } from "./candidate";
import { type Authority, publishSavedCommit } from "./publish";

const WORK = "11111111-1111-4111-8111-111111111111";

function candidate(
	path = "docs/a.md",
	message = `Fix\n\nWork-Item: ${WORK}`,
	session = `Agent-Session: tedi:${WORK}`,
): Candidate {
	return {
		main: "a".repeat(40),
		head: "b".repeat(40),
		tree: "c".repeat(40),
		pack: "UEFDSw==",
		commits: [
			{
				sha: "b".repeat(40),
				parents: 1,
				message: `${message}\n${session}`,
				author: "t",
				workItems: [...message.matchAll(/^Work-Item: (.*)$/gm)].map(
					(match) => match[1]!,
				),
			},
		],
		files: [{ path, mode: "100644", content: "text", binary: false }],
	};
}

const allowed: Authority = {
	ok: true,
	bundle: "AA==",
	handoff: {
		attemptId: WORK,
		workVersion: 1,
		commitSha: "d".repeat(40),
		baseSha: "a".repeat(40),
		parts: 1,
	},
	repository: {
		installationId: 1,
		repositoryId: 2,
		repository: "tedix-hq/tedix",
	},
};

function steps(over: Partial<Parameters<typeof publishSavedCommit>[0]> = {}) {
	return {
		authority: vi.fn(async () => allowed),
		check: vi.fn(async () => ({
			ok: true as const,
			candidate: candidate(),
			checks: [],
		})),
		push: vi.fn(async () => "published" as const),
		...over,
	};
}

describe("cloud publication", () => {
	it("refuses what only a runner may publish", () => {
		for (const path of [
			"scripts/dev/push.ts",
			".github/workflows/x.yml",
			"apps/tedi/cloudflare.config.ts",
			"package.json",
		])
			expect(
				refuseCandidate(candidate(path), WORK, WORK, protectedPattern),
				path,
			).toBeTruthy();
		for (const message of [
			"Fix",
			"Fix\n\nWork-Item: other",
			`Fix\n\nWork-Item: ${WORK}\nWork-Item: ${WORK}`,
			`Fix\n\nWork-Item: ${WORK}\nOps-Overlay: ${"e".repeat(40)} a`,
		])
			expect(
				refuseCandidate(
					candidate("docs/a.md", message),
					WORK,
					WORK,
					protectedPattern,
				),
				message,
			).toBeTruthy();
		for (const session of ["", "Agent-Session: tedi:another"])
			expect(
				refuseCandidate(
					candidate("docs/a.md", `Fix\n\nWork-Item: ${WORK}`, session),
					WORK,
					WORK,
					protectedPattern,
				),
				session,
			).toBeTruthy();
		expect(
			refuseCandidate(candidate(), WORK, WORK, protectedPattern),
		).toBeNull();
	});

	it("pushes nothing unless authority and every check say yes", async () => {
		const no: Authority = { ok: false, reason: "off" };
		for (const over of [
			{ authority: vi.fn(async () => no) },
			{
				authority: vi
					.fn()
					.mockResolvedValueOnce(allowed)
					.mockResolvedValueOnce(no),
			},
			{
				check: vi.fn(async () => ({
					ok: false as const,
					reason: "checks failed",
					checks: [],
				})),
			},
			{
				check: vi.fn(async () => {
					throw new Error("timed out");
				}),
			},
		]) {
			const run = steps(over);
			expect(
				(await publishSavedCommit(run, WORK, protectedPattern)).published,
			).toBe(false);
			expect(run.push).not.toHaveBeenCalled();
		}
	});

	it("checks again each time main moved, a limited number of times", async () => {
		const run = steps({ push: vi.fn(async () => "moved" as const) });
		expect(
			(await publishSavedCommit(run, WORK, protectedPattern)).published,
		).toBe(false);
		expect(run.check).toHaveBeenCalledTimes(3);
		expect(run.authority).toHaveBeenCalledTimes(6);
	});
});
