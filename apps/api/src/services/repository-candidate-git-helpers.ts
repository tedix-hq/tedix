export const CANDIDATE_GIT_LIMITS = {
	trees: 64,
	treeEntries: 1024,
	treeBytes: 64 * 1024,
	totalTreeBytes: 1024 * 1024,
	looseObjects: 137,
	rawObjectBytes: 1536 * 1024,
	storedBytes: 4 * 1024 * 1024,
	packBytes: 2 * 1024 * 1024,
	totalMs: 30_000,
} as const;

const encoder = new TextEncoder();

export class CandidateGitError extends Error {
	constructor(readonly reason: string) {
		super(reason);
		this.name = "CandidateGitError";
	}
}

type GitPerson = {
	name: string;
	email: string;
	timestamp: number;
	timezoneOffset: number;
};

export type CandidateCommitRecipe = {
	message: string;
	author: GitPerson;
	committer: GitPerson;
};

export type CandidateCommitBuild = {
	unchanged: boolean;
	commitOid: string;
	treeOid: string;
	pack: Uint8Array;
	objectManifestDigest: string;
	counters: {
		treeCount: number;
		treeBytes: number;
		rawObjectBytes: number;
		looseObjectCount: number;
		storedBytes: number;
		packBytes: number;
	};
};

export function check(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new CandidateGitError(reason);
}

export function deadline(at: number) {
	check(Number.isFinite(at) && at > Date.now(), "candidate_git_deadline");
	return Math.min(at, Date.now() + CANDIDATE_GIT_LIMITS.totalMs);
}

export function alive(at: number) {
	check(Date.now() < at, "candidate_git_deadline");
}

export async function until<T>(promise: Promise<T>, at: number): Promise<T> {
	alive(at);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new CandidateGitError("candidate_git_deadline")),
					Math.max(1, at - Date.now()),
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function digest(text: string) {
	return [
		...new Uint8Array(
			await crypto.subtle.digest("SHA-256", encoder.encode(text)),
		),
	]
		.map((n) => n.toString(16).padStart(2, "0"))
		.join("");
}

export function validateRecipe(recipe: CandidateCommitRecipe) {
	check(
		utf8Size(recipe.message, 8192, "candidate_git_commit_recipe") <= 8192 &&
			!recipe.message.includes("\0"),
		"candidate_git_commit_recipe",
	);
	for (const person of [recipe.author, recipe.committer])
		check(
			person.name.length > 0 &&
				person.name.length <= 128 &&
				!/[<>\r\n\0]/.test(person.name) &&
				/^[^<>\s\0]{1,128}@[^<>\s\0]{1,128}$/.test(person.email) &&
				Number.isSafeInteger(person.timestamp) &&
				person.timestamp >= 0 &&
				Number.isInteger(person.timezoneOffset) &&
				Math.abs(person.timezoneOffset) <= 840,
			"candidate_git_commit_recipe",
		);
}

export function utf8Size(text: string, limit: number, reason: string): number {
	check(text.length <= limit, reason);
	let bytes = 0;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code < 0x80) bytes++;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff) {
			const low = text.charCodeAt(++index);
			check(low >= 0xdc00 && low <= 0xdfff, reason);
			bytes += 4;
		} else {
			check(code < 0xdc00 || code > 0xdfff, reason);
			bytes += 3;
		}
		check(bytes <= limit, reason);
	}
	return bytes;
}
