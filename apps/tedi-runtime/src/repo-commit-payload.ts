import {
	classifyRepoCommitRisk,
	parseRepoCommitRevisionExpectation,
	REPO_COMMIT_WRITE_KIND,
	type RepoCommitRevisionExpectation,
	type RepoCommitWritePayload,
} from "@tedix/api-contract/schemas/repo-commit-write";
import { REPO_COMMIT_SUMMARY_PATH_CAP } from "./repo-commit-declaration";

export function parseRepoCommitLedgerRevisionExpectation(
	changesJson: string,
): RepoCommitRevisionExpectation | null {
	try {
		return parseRepoCommitRevisionExpectation(
			JSON.parse(changesJson)?.revisionExpectation,
		);
	} catch {
		return null;
	}
}

/** Read the selected clone's checkout, never substitute a fresh remote head. */
export async function readReviewedRepoBase(input: {
	owner: string;
	repo: string;
	baseRef: string;
	git: (argv: string[]) => Promise<{ stdout: string; exitCode: number }>;
}): Promise<string | null> {
	try {
		const origin = await input.git(["config", "--get", "remote.origin.url"]);
		if (origin.exitCode !== 0) return null;
		const url = new URL(origin.stdout.trim());
		if (
			url.protocol !== "https:" ||
			url.hostname !== "github.com" ||
			url.port ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			url.pathname.replace(/\.git$/, "").toLowerCase() !==
				`/${input.owner}/${input.repo}`.toLowerCase()
		)
			return null;
		const isSha = /^[a-f0-9]{40}$/.test(input.baseRef);
		if (
			!isSha &&
			(!/^[A-Za-z0-9_./-]+$/.test(input.baseRef) ||
				input.baseRef
					.split("/")
					.some((part) => !part || part === "." || part === ".."))
		)
			return null;
		const base = await input.git(["rev-parse", "HEAD"]);
		const sha = base.stdout.trim();
		return base.exitCode === 0 &&
			/^[a-f0-9]{40}$/.test(sha) &&
			(!isSha || sha === input.baseRef)
			? sha
			: null;
	} catch {
		return null;
	}
}

/** Shared with the publish fence, which compares these capped lists. */
const PATH_CAP = REPO_COMMIT_SUMMARY_PATH_CAP;

export interface RepoCommitChangeSet {
	/** Path → content string (null = delete). */
	changes: { path: string; content: string | null }[];
}

export interface BuildRepoCommitPayloadInput {
	organizationId: string;
	tediId: string;
	conversationId: string;
	homeRunId: string | null;
	owner: string;
	repo: string;
	baseRef: string;
	branch: string;
	message: string;
	openPr: boolean;
	prBase: string | null;
	changeSet: RepoCommitChangeSet;
	/**
	 * Exact content fingerprint from the publish fence's declaration for this
	 * same changeset ({@link buildRepoCommitDeclaration}). Pass the declaration's
	 * own value — never recompute it here. The fingerprint has exactly one
	 * producer, so the copy that reaches D1 and the copy in the tedi's DO store
	 * cannot disagree. Omitted only where no declaration exists.
	 */
	changeFingerprint?: string | null;
	revisionExpectation?: RepoCommitRevisionExpectation | null;
	executionLedgerId: string;
}

/**
 * Build the approval payload from the change set.
 *
 * Produces a summary (paths + byte counts) only — never file contents or tokens.
 * addedOrModified and deleted path lists are each capped at PATH_CAP entries.
 */
export function buildRepoCommitPayload(
	input: BuildRepoCommitPayloadInput,
): RepoCommitWritePayload {
	const enc = new TextEncoder();

	let totalBytes = 0;
	const addedOrModifiedPaths: string[] = [];
	const deletedPaths: string[] = [];

	for (const c of input.changeSet.changes) {
		if (c.content === null) {
			deletedPaths.push(c.path);
		} else {
			addedOrModifiedPaths.push(c.path);
			totalBytes += enc.encode(c.content).byteLength;
		}
	}

	const riskTier = classifyRepoCommitRisk({
		baseRef: input.baseRef,
		branch: input.branch,
	});

	const payload: RepoCommitWritePayload = {
		kind: REPO_COMMIT_WRITE_KIND,
		organizationId: input.organizationId,
		tediId: input.tediId,
		conversationId: input.conversationId,
		homeRunId: input.homeRunId,
		owner: input.owner,
		repo: input.repo,
		baseRef: input.baseRef,
		branch: input.branch,
		message: input.message,
		openPr: input.openPr,
		prBase: input.prBase,
		changeSummary: {
			fileCount: input.changeSet.changes.length,
			addedOrModified: addedOrModifiedPaths.slice(0, PATH_CAP),
			deleted: deletedPaths.slice(0, PATH_CAP),
			totalBytes,
		},
		changeFingerprint: input.changeFingerprint ?? null,
		revisionExpectation: input.revisionExpectation ?? null,
		riskTier,
		executionLedgerId: input.executionLedgerId,
	};

	return payload;
}
