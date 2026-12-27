import {
	WorkstationDispatchUnknownError,
	withWorkstationObservationDeadline,
} from "./computer-body";
import {
	execCheckpointCommand,
	quote,
	type WithLockedCheckpoint,
} from "./recovery-checkpoint-lock";
import {
	byteLength,
	CHECKPOINT_COMMIT,
	MAX_CHECKPOINT_BYTES,
	parseCheckpointManifest,
	RECOVERY_CHECKPOINT_VERSION,
	validateCheckpointIdentity,
	type BundleDescriptor,
	type RecoveryCheckpointManifest,
	type RecoveryCheckpointProvenance,
} from "./recovery-checkpoint-manifest";

// Preserve the command budget plus the former 15-second transport grace.
const OBSERVATION_TIMEOUT_MS = 60_000;
const SAVED_WORK_NOT_RESTORED = "saved_work_not_restored";

type CheckpointStorage = {
	get(
		key: string,
	): Promise<{ etag: string; size: number; text(): Promise<string> } | null>;
	put(
		key: string,
		value: string,
		options?: {
			httpMetadata?: { contentType?: string };
			onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
		},
	): Promise<{ etag: string } | null>;
};

export type WorkstationRecoveryCheckpointResult = {
	baseCommit?: string;
	bytes?: number;
	error?: string;
	executionId?: string;
	observation?: "unknown";
	patchKey?: string;
	bundleKey?: string;
	provenance?: RecoveryCheckpointProvenance;
	preparedStartSha?: string;
	/** The saved work's start is not in this checkout, so nothing was restored. */
	missingStartSha?: string;
	status:
		| "already_restored"
		| "clean"
		| "failed"
		| "missing"
		| "persisted"
		| "restored"
		| "unavailable";
};

type CheckpointInput = {
	manifestKey: string;
	storage: CheckpointStorage | null;
	workdir: string;
	preparedStartSha: string;
	canonicalCommit?: (sha: string) => Promise<string>;
	provenance: RecoveryCheckpointProvenance;
	withLockedCheckpoint: WithLockedCheckpoint;
};

function fail(error: unknown): WorkstationRecoveryCheckpointResult {
	return {
		status: "failed",
		...(error instanceof WorkstationDispatchUnknownError
			? { executionId: error.executionId, observation: "unknown" as const }
			: {}),
		error: error instanceof Error ? error.message : String(error),
	};
}
function base64Length(bytes: number): number {
	return 4 * Math.ceil(bytes / 3);
}
async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}
// One native invocation observes HEAD, objects and the dirty patch under the caller's
// writer lock. Bound files before emitting their encoded contents over transport.
function captureCommand(
	preparedStartSha: string,
	previous: RecoveryCheckpointManifest | undefined,
): string {
	// A checkout that captured or restored the saved commit has had it as HEAD.
	const unrestoredCommit =
		previous?.preparedStartSha && !previous.clean ? previous.baseCommit : null;
	return [
		"set -euo pipefail",
		"head=$(git rev-parse --verify HEAD)",
		`git merge-base --is-ancestor ${quote(preparedStartSha)} "$head" || { echo 'prepared start is not an available ancestor of HEAD' >&2; exit 1; }`,
		'tmp=$(mktemp -d "$(git rev-parse --absolute-git-dir)/tedix-capture.XXXXXX")',
		`trap 'rm -f "$tmp/patch" "$tmp/bundle"; rmdir "$tmp"' EXIT`,
		': > "$tmp/bundle"',
		`if [ "$head" != ${quote(preparedStartSha)} ]; then rm "$tmp/bundle"; git bundle create "$tmp/bundle" HEAD ^${quote(preparedStartSha)}; fi`,
		'git diff --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --binary --full-index HEAD > "$tmp/patch"',
		'while IFS= read -r -d "" path; do code=0; git diff --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --binary --no-index -- /dev/null "$path" >> "$tmp/patch" || code=$?; if [ "$code" -ne 0 ] && [ "$code" -ne 1 ]; then exit "$code"; fi; done < <(git ls-files --others --exclude-standard -z)',
		`bytes=$(( $(wc -c < "$tmp/patch") + $(wc -c < "$tmp/bundle") )); [ "$bytes" -le ${MAX_CHECKPOINT_BYTES} ] || { echo 'recovery checkpoint exceeds ${MAX_CHECKPOINT_BYTES} bytes' >&2; exit 1; }`,
		`if [ ! -s "$tmp/patch" ] && [ -n "$(git status --porcelain=v1)" ]; then echo 'dirty repository produced no recoverable patch' >&2; exit 1; fi`,
		...(unrestoredCommit
			? [
					`if [ "$head" != ${quote(unrestoredCommit)} ] && ! grep -qsE ${quote(`^[0-9a-f]+ ${unrestoredCommit} `)} "$(git rev-parse --absolute-git-dir)/logs/HEAD"; then`,
					`if [ "$bytes" -eq 0 ]; then echo ${SAVED_WORK_NOT_RESTORED}; exit 0; fi`,
					`echo 'this checkout never restored the saved commit ${unrestoredCommit}; its new changes must not replace that saved work' >&2; exit 1`,
					"fi",
				]
			: []),
		'printf "%s\\n" "$head"; base64 < "$tmp/bundle" | tr -d "\\r\\n"; printf "\\n"; base64 < "$tmp/patch" | tr -d "\\r\\n"; printf "\\n"',
	].join("\n");
}

function decode(value: string): string {
	if (
		value.length > Math.ceil(MAX_CHECKPOINT_BYTES / 3) * 4 ||
		/[^A-Za-z0-9+/=]/.test(value)
	) {
		throw new Error("invalid or oversized checkpoint transport payload");
	}
	const decoded = atob(value);
	if (decoded.length > MAX_CHECKPOINT_BYTES)
		throw new Error("oversized checkpoint transport payload");
	return decoded;
}
function encodeText(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 8192)
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
	return btoa(binary);
}

async function putPayload(
	storage: CheckpointStorage,
	key: string,
	value: string,
	contentType: string,
): Promise<void> {
	const written = await storage.put(key, value, {
		onlyIf: { etagDoesNotMatch: "*" },
		httpMetadata: { contentType },
	});
	if (!written) {
		const existing = await storage.get(key);
		if (!existing || (await existing.text()) !== value)
			throw new Error(
				"existing immutable checkpoint payload failed integrity check",
			);
	}
}

/** Durably acknowledge captured Git-visible state; callers must retain the body
 * on failure and must never replay the original mutation to obtain a checkpoint. */
export async function persistWorkstationRecoveryCheckpoint(
	input: CheckpointInput & {
		patchPrefix: string;
		reason: string;
	},
): Promise<WorkstationRecoveryCheckpointResult> {
	if (!input.storage) return { status: "unavailable" };
	try {
		validateCheckpointIdentity(input);
		const previous = await input.storage.get(input.manifestKey);
		const previousManifest = previous
			? parseCheckpointManifest(await previous.text())
			: undefined;
		const captured = await input.withLockedCheckpoint((native) =>
			execCheckpointCommand(
				native,
				captureCommand(input.preparedStartSha, previousManifest),
			),
		);
		// Nothing here to save. Publishing this empty checkout would drop the only
		// pointer to the work that could not be restored into it.
		if (captured.trim() === SAVED_WORK_NOT_RESTORED)
			return {
				preparedStartSha: input.preparedStartSha,
				provenance: input.provenance,
				status: "clean",
			};
		const [baseCommit, bundleBase64, patchBase64, extra] = captured.split("\n");
		if (
			!baseCommit ||
			!CHECKPOINT_COMMIT.test(baseCommit) ||
			bundleBase64 === undefined ||
			patchBase64 === undefined ||
			extra !== "" ||
			captured.split("\n").length !== 4
		) {
			throw new Error("invalid checkpoint capture envelope");
		}
		const bundleBytes = decode(bundleBase64).length;
		const patch = patchBase64;
		const bytes = decode(patchBase64).length;
		if (
			bytes + bundleBytes > MAX_CHECKPOINT_BYTES ||
			(baseCommit !== input.preparedStartSha && !bundleBytes)
		)
			throw new Error("invalid or oversized checkpoint capture");
		const patchKey = `${input.patchPrefix}/${await sha256(patch)}.patch`;
		const bundleHash = bundleBytes ? await sha256(bundleBase64) : undefined;
		const bundle: BundleDescriptor | undefined = bundleHash
			? {
					key: `${input.patchPrefix}/${bundleHash}.bundle`,
					bytes: bundleBytes,
					sha256: bundleHash,
					prerequisite: input.preparedStartSha,
				}
			: undefined;
		const manifest: RecoveryCheckpointManifest = {
			version: RECOVERY_CHECKPOINT_VERSION,
			baseCommit,
			bytes,
			createdAt: new Date().toISOString(),
			patchKey,
			patchEncoding: "base64",
			reason: input.reason,
			workdir: input.workdir,
			provenance: input.provenance,
			preparedStartSha: input.preparedStartSha,
			...(bundle ? { bundle } : {}),
			...(bytes === 0 && !bundle ? { clean: true as const } : {}),
		};
		// Hash-addressed payloads are immutable. Never remove a previous reader's data.
		await putPayload(
			input.storage,
			patchKey,
			patch,
			"text/plain; charset=utf-8",
		);
		if (bundle)
			await putPayload(input.storage, bundle.key, bundleBase64, "text/plain");
		const published = await input.storage.put(
			input.manifestKey,
			`${JSON.stringify(manifest)}\n`,
			{
				onlyIf: previous
					? { etagMatches: previous.etag }
					: { etagDoesNotMatch: "*" },
				httpMetadata: { contentType: "application/json" },
			},
		);
		if (!published)
			throw new Error(
				"recovery checkpoint publication conflict; captured state was not made active",
			);
		return {
			baseCommit,
			bytes,
			patchKey,
			...(bundle ? { bundleKey: bundle.key } : {}),
			provenance: input.provenance,
			preparedStartSha: input.preparedStartSha,
			status: manifest.clean ? "clean" : "persisted",
		};
	} catch (error) {
		return fail(error);
	}
}

/** Restore commits plus dirty bytes into a clean, compatible prepared repository.
 * Temporary payloads, preflight and application share the caller's writer lock. */
export async function restoreWorkstationRecoveryCheckpoint(
	input: CheckpointInput,
): Promise<WorkstationRecoveryCheckpointResult> {
	if (!input.storage) return { status: "unavailable" };
	try {
		validateCheckpointIdentity(input);
		const object = await input.storage.get(input.manifestKey);
		if (!object) return { status: "missing" };
		const storedManifest = parseCheckpointManifest(await object.text());
		// A modern checkpoint contains physical Git objects. A publication alias
		// can name a different commit that the bundle did not carry.
		const manifest =
			!storedManifest.preparedStartSha && input.canonicalCommit
				? {
						...storedManifest,
						baseCommit: await input.canonicalCommit(storedManifest.baseCommit),
					}
				: storedManifest;
		if (
			manifest.workdir !== input.workdir ||
			(manifest.provenance &&
				manifest.provenance.taskId !== input.provenance.taskId)
		) {
			throw new Error("recovery checkpoint repository/task identity mismatch");
		}
		const patchObject = await input.storage.get(manifest.patchKey);
		if (!patchObject) throw new Error("recovery patch is missing");
		const maxPatchSize =
			manifest.patchEncoding === "base64"
				? base64Length(manifest.bytes)
				: manifest.bytes;
		if (patchObject.size > maxPatchSize)
			throw new Error("recovery patch integrity check failed");
		const patch = await patchObject.text();
		if (
			(manifest.patchEncoding === "base64"
				? decode(patch).length
				: byteLength(patch)) !== manifest.bytes ||
			!manifest.patchKey.endsWith(`/${await sha256(patch)}.patch`)
		)
			throw new Error("recovery patch integrity check failed");
		let bundleBase64 = "";
		if (manifest.bundle) {
			const object = await input.storage.get(manifest.bundle.key);
			if (!object) throw new Error("recovery bundle is missing");
			if (object.size > base64Length(manifest.bundle.bytes))
				throw new Error("recovery bundle integrity check failed");
			bundleBase64 = await object.text();
			if (
				decode(bundleBase64).length !== manifest.bundle.bytes ||
				(await sha256(bundleBase64)) !== manifest.bundle.sha256
			)
				throw new Error("recovery bundle integrity check failed");
		}
		const receipt = {
			baseCommit: manifest.baseCommit,
			bytes: manifest.bytes,
			patchKey: manifest.patchKey,
			...(manifest.bundle ? { bundleKey: manifest.bundle.key } : {}),
			provenance: manifest.provenance,
			preparedStartSha: manifest.preparedStartSha,
		};
		if (manifest.clean)
			return await input.withLockedCheckpoint(async () => ({
				...receipt,
				status: "clean" as const,
			}));
		const savedStart = manifest.preparedStartSha ?? manifest.baseCommit;
		const markerName = `tedix-recovery-${await sha256(`${manifest.baseCommit}:${manifest.patchKey}`)}`;
		const state = await input.withLockedCheckpoint(async (native) => {
			// Payload staging is outside the checkout; the one restore process owns
			// all protected changes and deletes its own input only after it settles.
			const directory = `/tmp/tedix-restore-${crypto.randomUUID()}`;
			const patchPath = `${directory}.patch`;
			const bundlePath = `${directory}.bundle`;
			let restoredState: string | undefined;
			let operationError: unknown;

			try {
				await withWorkstationObservationDeadline(
					() =>
						native.writeFile(
							`${patchPath}.base64`,
							manifest.patchEncoding === "base64" ? patch : encodeText(patch),
						),
					{
						timeoutMs: OBSERVATION_TIMEOUT_MS,
						operation: "recovery checkpoint write",
					},
				);
				if (manifest.bundle)
					await withWorkstationObservationDeadline(
						() => native.writeFile(`${bundlePath}.base64`, bundleBase64),
						{
							timeoutMs: OBSERVATION_TIMEOUT_MS,
							operation: "recovery checkpoint write",
						},
					);
				restoredState = (
					await execCheckpointCommand(
						native,
						[
							"set -euo pipefail",
							`trap ${quote(`status=$?; if ! rm -f -- ${[patchPath, `${patchPath}.base64`, bundlePath, `${bundlePath}.base64`, `${directory}.index`, `${directory}.combined.patch`].map(quote).join(" ")}; then echo "recovery cleanup failed" >&2; exit 1; fi; exit "$status"`)} EXIT`,
							`base64 -d < ${quote(`${patchPath}.base64`)} > ${quote(patchPath)}`,
							`marker="$(git rev-parse --absolute-git-dir)/${markerName}"`,
							`git cat-file -e ${quote(`${savedStart}^{commit}`)} 2>/dev/null || { echo missing_start; exit 0; }`,
							...(manifest.bundle
								? [
										`base64 -d < ${quote(`${bundlePath}.base64`)} > ${quote(bundlePath)}`,
										`git bundle verify ${quote(bundlePath)} >&2`,
										// Without maintenance.auto=false, fetch detaches a background repack that runs beside the checkout below.
										`git -c core.hooksPath=/dev/null -c maintenance.auto=false fetch --no-write-fetch-head ${quote(bundlePath)} HEAD >&2`,
									]
								: []),
							`git cat-file -e ${quote(`${manifest.baseCommit}^{commit}`)}`,
							`git merge-base --is-ancestor ${quote(input.preparedStartSha)} ${quote(manifest.baseCommit)} || { echo 'recovery HEAD is incompatible with prepared start' >&2; exit 1; }`,
							'if [ -f "$marker" ]; then echo already_restored; exit 0; fi',
							`head=$(git rev-parse HEAD); [ "$head" = ${quote(input.preparedStartSha)} ] || [ "$head" = ${quote(manifest.baseCommit)} ] || { echo 'refusing to replace unrelated HEAD' >&2; exit 1; }`,
							`if [ -n "$(git status --porcelain=v1)" ]; then echo 'refusing to apply a recovery checkpoint over unrelated dirty work' >&2; exit 1; fi`,
							`export GIT_INDEX_FILE=${quote(`${directory}.index`)}; git read-tree ${quote(manifest.baseCommit)}`,
							...(manifest.bytes
								? [
										`git apply --cached --binary --whitespace=nowarn ${quote(patchPath)}`,
									]
								: []),
							`git diff --cached --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --binary --full-index HEAD > ${quote(`${directory}.combined.patch`)}`,
							"unset GIT_INDEX_FILE",
							`if [ -s ${quote(`${directory}.combined.patch`)} ]; then git apply --check --binary ${quote(`${directory}.combined.patch`)}; fi`,
							`git -c core.hooksPath=/dev/null checkout --detach --no-overwrite-ignore ${quote(manifest.baseCommit)} >&2`,
							...(manifest.bytes
								? [`git apply --binary --whitespace=nowarn ${quote(patchPath)}`]
								: []),
							'touch "$marker"; echo restored',
						].join("\n"),
					)
				).trim();
			} catch (error) {
				operationError = error ?? new Error("checkpoint restore failed");
			}
			if (operationError) throw operationError;
			return restoredState;
		});
		if (state === "missing_start")
			return {
				...receipt,
				status: "failed",
				missingStartSha: savedStart,
				error: `the saved work starts from commit ${savedStart}, which is not in this checkout`,
			};
		if (state !== "restored" && state !== "already_restored")
			throw new Error("invalid recovery restore receipt");
		return { ...receipt, status: state };
	} catch (error) {
		return fail(error);
	}
}
