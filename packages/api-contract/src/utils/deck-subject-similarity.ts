const STOPWORDS = new Set(
	"the a an to of for and or in on at by with from your you our this that is are be it its into about".split(
		" ",
	),
);

function contentWords(value: string) {
	return new Set(
		(
			value
				.normalize("NFKC")
				.toLowerCase()
				.match(/[\p{L}\p{N}]+/gu) ?? []
		).filter((word) => word.length > 1 && !STOPWORDS.has(word)),
	);
}

/** Jaccard overlap of content words; 1 means the same words. */
export function subjectSimilarity(a: string, b: string) {
	const x = contentWords(a);
	const y = contentWords(b);
	if (!x.size && !y.size) return 1;
	let shared = 0;
	for (const word of x) if (y.has(word)) shared += 1;
	return shared / (x.size + y.size - shared);
}
