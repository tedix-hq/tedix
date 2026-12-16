/**
 * Whether the Worker running a release-pinned tool schema sync step already
 * runs a newer release than the one the caller deployed.
 *
 * Overlapping Ships race on the api Worker: the older Ship's sync can then
 * never see its own release, and waiting for it only fails that Ship. The
 * newer Ship starts its own sync, so the older one can stop as superseded.
 * The previous Worker (still serving right after promotion) must keep
 * waiting, so anything this cannot prove counts as not superseded.
 */
export async function releaseIsSuperseded(input: {
	releaseSha: string;
	runningSha: string | undefined;
	repository: string | undefined;
	/** CF_VERSION_METADATA.timestamp: when the running version was uploaded. */
	versionUploadedAt: string | undefined;
	/** The instance was created after the caller deployed releaseSha. */
	instanceCreatedAt: Date | undefined;
}): Promise<boolean> {
	const { releaseSha, runningSha, repository } = input;
	if (!runningSha || !/^[a-f0-9]{40}$/.test(runningSha)) return false;
	if (runningSha === releaseSha) return false;

	// A version uploaded after this instance was created came from a later
	// deploy than the one that created it.
	const uploaded = Date.parse(input.versionUploadedAt ?? "");
	const created = input.instanceCreatedAt?.getTime() ?? Number.NaN;
	if (
		Number.isFinite(uploaded) &&
		Number.isFinite(created) &&
		uploaded > created
	)
		return true;

	// A newer Ship can upload before the older one creates this instance;
	// commit ancestry still identifies it.
	if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) return false;
	try {
		const response = await fetch(
			`https://api.github.com/repos/${repository}/compare/${releaseSha}...${runningSha}`,
			{
				headers: {
					Accept: "application/vnd.github+json",
					"User-Agent": "Tedix-tool-schema-sync",
				},
				redirect: "manual",
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (!response.ok) return false;
		const result = (await response.json()) as {
			status?: string;
			merge_base_commit?: { sha?: string };
		};
		return (
			result.status === "ahead" && result.merge_base_commit?.sha === releaseSha
		);
	} catch {
		return false;
	}
}
