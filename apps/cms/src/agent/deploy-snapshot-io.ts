import type { TenantBundleSourceRevision } from "@tedix/provisioning/cms";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { sleep } from "@tedix/worker-kit/sleep";
import type { CmsSandbox } from "../sandbox";
import { CmsUnknownProcessOutcomeError } from "./cms-restore-permit";
import {
	stagingFileKey,
	stagingManifestKey,
	stagingPrefix,
	stagingStaticKey,
} from "./deploy-staging";
import { stageDeployedThemeSource } from "./deployed-theme-source";
import type { RecordDeployPhase } from "./deploy-status";
import type { ThemeRelease } from "./theme-release";

const MAIN_MODULE = "entry.mjs";
const SNAPSHOT_IO_BATCH = 2;
const SNAPSHOT_IO_RETRIES = 4;

async function withSnapshotIoRetry<T>(
	label: string,
	fn: () => Promise<T>,
): Promise<T> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= SNAPSHOT_IO_RETRIES; attempt++) {
		try {
			return await fn();
		} catch (err) {
			lastError = err;
			if (attempt === SNAPSHOT_IO_RETRIES) break;
			await sleep(250 * attempt ** 2);
		}
	}
	throw new Error(
		`${label} failed after ${SNAPSHOT_IO_RETRIES} attempts: ${errorMessage(lastError)}`,
	);
}

async function readSandboxTextFile(
	sandbox: CmsSandbox,
	path: string,
): Promise<string> {
	return withSnapshotIoRetry(`read ${path}`, async () => {
		const result = await sandbox.readFile(path);
		return result.content;
	});
}

async function stageSandboxBinaryFile(
	sandbox: CmsSandbox,
	bucket: R2Bucket,
	path: string,
	key: string,
): Promise<number> {
	return withSnapshotIoRetry(`stage binary ${path}`, async () => {
		const file = await sandbox.readFile(path, { encoding: "none" });
		const bytes =
			file.content instanceof Uint8Array
				? file.content
				: new TextEncoder().encode(file.content);
		await bucket.put(key, bytes);
		return bytes.byteLength;
	});
}

interface BuiltTheme {
	workspace: string;
	stagingAttemptId: string;
	sourceDigest: string;
	release: ThemeRelease;
}

export async function stageDeploySnapshot({
	sandbox,
	bucket,
	orgSlug,
	templateSlug,
	built,
	buildAttempt,
	sourceRevision,
	includePreviewImages,
	record,
}: {
	sandbox: CmsSandbox;
	bucket: R2Bucket;
	orgSlug: string;
	templateSlug: string;
	built: BuiltTheme;
	buildAttempt: () => Promise<BuiltTheme>;
	sourceRevision: TenantBundleSourceRevision | null;
	includePreviewImages: boolean;
	record: RecordDeployPhase;
}) {
	let currentBuild = built;
	if (
		!(await sandbox.pathExists(`${built.workspace}/dist/server/${MAIN_MODULE}`))
	) {
		await record(
			"build-and-snapshot",
			"running",
			"Build output disappeared; rebuilding pinned source",
		);
		currentBuild = await buildAttempt();
	}
	const bundleDir = `${currentBuild.workspace}/dist/server`;
	const staticDir = `${currentBuild.workspace}/dist/client/_astro`;
	const imagesDir = `${currentBuild.workspace}/dist/client/images`;
	const stagingAttemptId = `${currentBuild.stagingAttemptId}-s${crypto.randomUUID()}`;

	// List all .mjs files under dist/server.
	const listExec = await (
		await sandbox.exec([
			"bash",
			"-lc",
			`cd '${bundleDir}' && find . -name '*.mjs' -type f | sed 's|^\\./||' | sort`,
		])
	).output({ encoding: "utf8", maxBytes: 16 * 1024 * 1024 });
	if (listExec.timedOut) {
		throw new CmsUnknownProcessOutcomeError(
			"CMS bundle listing outcome is unknown",
		);
	}
	if (
		listExec.exitCode !== 0 ||
		listExec.signal !== undefined ||
		listExec.truncated
	) {
		throw new Error(
			`File listing failed: ${listExec.stderr || listExec.stdout}`,
		);
	}
	const filePaths = listExec.stdout
		.split("\n")
		.map((p) => p.trim())
		.filter((p) => p.length > 0 && p.endsWith(".mjs"));

	if (!filePaths.includes(MAIN_MODULE)) {
		throw new Error(
			`Bundle entry "${MAIN_MODULE}" missing — did build succeed?`,
		);
	}
	await record(
		"build-and-snapshot",
		"running",
		"Bundle module files discovered",
		{ fileCount: filePaths.length },
	);

	// Read + stage each file with low concurrency. Sandbox RPC file reads
	// can transiently drop the connection after long builds, so every read
	// is retried before the workflow spends another full build attempt.
	let totalSize = 0;
	for (let i = 0; i < filePaths.length; i += SNAPSHOT_IO_BATCH) {
		const outcomes = await Promise.allSettled(
			filePaths.slice(i, i + SNAPSHOT_IO_BATCH).map(async (filePath) => {
				const content = await readSandboxTextFile(
					sandbox,
					`${bundleDir}/${filePath}`,
				);
				const bytes = new TextEncoder().encode(content);
				await bucket.put(
					stagingFileKey(orgSlug, stagingAttemptId, filePath),
					bytes,
				);
				totalSize += bytes.byteLength;
			}),
		);
		const failed = outcomes.find(
			(outcome): outcome is PromiseRejectedResult =>
				outcome.status === "rejected",
		);
		if (failed) throw failed.reason;
	}

	if (!sourceRevision) {
		await withSnapshotIoRetry("stage theme source", () =>
			stageDeployedThemeSource({
				sandbox,
				bucket,
				orgSlug,
				stagingAttemptId,
				templateSlug,
				workspace: currentBuild.workspace,
			}),
		);
	}

	const manifest = {
		release: currentBuild.release,
		mainModule: MAIN_MODULE,
		files: filePaths,
		sourceRevision: sourceRevision ?? {
			kind: "editable_source_digest" as const,
			value: currentBuild.sourceDigest,
		},
	};
	await bucket.put(
		stagingManifestKey(orgSlug, stagingAttemptId),
		JSON.stringify(manifest),
	);

	const listRelativeFiles = async (dir: string) =>
		(await sandbox.pathExists(dir))
			? (await sandbox.listFiles(dir, { recursive: true }))
					.filter((file) => file.type === "file")
					.map((file) => file.relativePath)
					.sort()
			: [];
	const staticRelPaths = await listRelativeFiles(staticDir);
	const previewImagePaths = includePreviewImages
		? await listRelativeFiles(imagesDir)
		: [];
	// Astro filenames are content-hashed. Public image names can repeat in
	// different directories, so preserve the entire path in the candidate.
	const staticFilenames = staticRelPaths.map((path) => path.split("/").pop()!);
	const assets = [
		...staticRelPaths.map((path, index) => ({
			path: `${staticDir}/${path}`,
			key: stagingStaticKey(orgSlug, stagingAttemptId, staticFilenames[index]!),
		})),
		...previewImagePaths.map((path) => ({
			path: `${imagesDir}/${path}`,
			key: `${stagingPrefix(orgSlug, stagingAttemptId)}/images/${path}`,
		})),
	];

	let staticSize = 0;
	for (let i = 0; i < assets.length; i += SNAPSHOT_IO_BATCH) {
		const outcomes = await Promise.allSettled(
			assets.slice(i, i + SNAPSHOT_IO_BATCH).map(async ({ path, key }) => {
				staticSize += await stageSandboxBinaryFile(sandbox, bucket, path, key);
			}),
		);
		const failed = outcomes.find(
			(outcome): outcome is PromiseRejectedResult =>
				outcome.status === "rejected",
		);
		if (failed) throw failed.reason;
	}

	const staticManifest = {
		filenames: staticFilenames,
		...(previewImagePaths.length ? { previewImagePaths } : {}),
	};
	await bucket.put(
		`${stagingPrefix(orgSlug, stagingAttemptId)}/static-manifest.json`,
		JSON.stringify(staticManifest),
	);

	await record("build-and-snapshot", "complete", "Bundle staged in R2", {
		fileCount: filePaths.length,
		totalSize,
		staticCount: assets.length,
		staticSize,
	});

	return {
		workspace: currentBuild.workspace,
		stagingAttemptId,
		fileCount: filePaths.length,
		totalSize,
		staticCount: assets.length,
		staticSize,
	};
}
