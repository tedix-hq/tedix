import {
	themeCandidateKey,
	type CmsThemeCandidate,
} from "@tedix/provisioning/cms-theme-candidate";

/** Scan one catalog page per tick; retain the cursor so newer candidates cannot starve expiry. */
export async function cleanupThemeCandidates(
	bucket: R2Bucket,
	now = Date.now(),
) {
	const checkpoint = "theme-candidate-cleanup-cursor.json";
	const saved = await bucket.get(checkpoint);
	const cursor = saved
		? (await saved.json<{ cursor?: string }>()).cursor
		: undefined;
	const page = await bucket.list({
		prefix: "theme-candidates/",
		limit: 100,
		cursor,
	});
	for (const item of page.objects) {
		const object = await bucket.get(item.key);
		if (!object) continue;
		const candidate = await object.json<CmsThemeCandidate>();
		if (Date.parse(candidate.expiresAt) > now) continue;
		if (
			item.key !== themeCandidateKey(candidate.slug, candidate.id) ||
			candidate.r2Prefix !==
				`themes/${candidate.slug}/staging/${candidate.stagingAttemptId}/`
		)
			throw new Error("Invalid candidate cleanup prefix");
		let filesCursor: string | undefined;
		do {
			const files = await bucket.list({
				prefix: candidate.r2Prefix,
				cursor: filesCursor,
			});
			if (files.objects.length)
				await bucket.delete(files.objects.map((file) => file.key));
			filesCursor = files.truncated ? files.cursor : undefined;
		} while (filesCursor);
		await bucket.delete(item.key);
	}
	await bucket.put(
		checkpoint,
		JSON.stringify({ cursor: page.truncated ? page.cursor : undefined }),
	);
}
