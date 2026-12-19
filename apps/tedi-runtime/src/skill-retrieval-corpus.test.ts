import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { selectRetrievedSkills } from "@tedix/context-core/skill-retrieval";
import {
	SKILL_RETRIEVAL_DEFAULT_MIN_OVERLAP,
	SKILL_RETRIEVAL_DEFAULT_TOP_K,
	SKILL_RETRIEVAL_MAX_TOP_K,
} from "@tedix/context-core/skill-retrieval-options";
import type { SkillSearchEntry } from "./brain/platform-client-skills";
import {
	buildRetrievalCorpus,
	DoSkillRetrievalCorpusStore,
	parseSkillRetrievalKnobs,
	SKILL_RETRIEVAL_CORPUS_MAX_CONTENT_CHARS,
	SKILL_RETRIEVAL_CORPUS_MAX_SKILLS,
} from "./skill-retrieval-corpus-store-do";

function entry(
	slug: string,
	overrides: Partial<SkillSearchEntry> = {},
): SkillSearchEntry {
	return {
		id: slug,
		slug,
		title: "Weekly report",
		lifecycleState: "active",
		tediId: "reporting-tedi",
		...overrides,
	};
}

{
	const corpus = buildRetrievalCorpus([
		entry("weekly-report", { lifecycleState: "proven" }),
		entry("org-report", {
			tediId: null,
			toolIds: ["list_invoices"],
		}),
		entry("inventory", {
			title: "Inventory review",
			lifecycleState: "crystallized",
		}),
		...["draft", "stale", "archived", null, "constructor", "__proto__"].map(
			(lifecycleState) =>
				entry(`excluded-${lifecycleState}`, { lifecycleState }),
		),
	]);
	assert.deepEqual(
		corpus.map((skill) => skill.slug),
		["weekly-report", "org-report", "inventory"],
		"index eligible tedi-owned and org-wide skills only",
	);

	const db = new Database(":memory:");
	const store = new DoSkillRetrievalCorpusStore({
		sql<T>(
			strings: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			return db.query(strings.join("?")).all(...values) as T[];
		},
	});
	assert.equal(store.load(), null, "a fresh store is a cache miss");
	store.save(corpus);
	const loaded = store.load();
	assert.ok(
		loaded && loaded.updatedAt > 0,
		"saved corpus has a refresh timestamp",
	);
	const matches = selectRetrievedSkills(
		loaded.skills,
		"Weekly report for invoices",
	);
	assert.deepEqual(
		matches.map(({ skill }) => skill.slug),
		["org-report", "weekly-report"],
		"the saved corpus retains tool keywords for ranking",
	);

	store.save([]);
	assert.deepEqual(
		store.load()?.skills,
		[],
		"saving an empty corpus replaces the previous one",
	);

	const [valid] = corpus;
	for (const json of [
		"{",
		"{}",
		JSON.stringify([valid, { ...valid, title: null }]),
		JSON.stringify([{ ...valid, toolIds: [null] }]),
		JSON.stringify([{ ...valid, preconditions: { notWhen: "busy" } }]),
	]) {
		db.query("UPDATE skill_retrieval_corpus SET corpus_json = ?").all(json);
		assert.equal(store.load(), null, `malformed cache is a miss: ${json}`);
	}

	const legacy = {
		id: "minimal",
		title: "Weekly report",
		lifecycleState: "active",
	};
	store.save([legacy]);
	assert.deepEqual(
		store.load()?.skills,
		[legacy],
		"old rows can omit optional fields",
	);
	db.close();
}

{
	const longContent = "x".repeat(SKILL_RETRIEVAL_CORPUS_MAX_CONTENT_CHARS + 1);
	const entries = Array.from(
		{ length: SKILL_RETRIEVAL_CORPUS_MAX_SKILLS + 1 },
		(_, index) => entry(`report-${index}`, { content: longContent }),
	);
	const corpus = buildRetrievalCorpus(entries);
	assert.equal(
		corpus.length,
		SKILL_RETRIEVAL_CORPUS_MAX_SKILLS,
		"corpus size is capped",
	);
	assert.equal(
		corpus[0]?.content?.length,
		SKILL_RETRIEVAL_CORPUS_MAX_CONTENT_CHARS,
		"each skill's stored content is capped",
	);
}

{
	const defaults = {
		topK: SKILL_RETRIEVAL_DEFAULT_TOP_K,
		minOverlap: SKILL_RETRIEVAL_DEFAULT_MIN_OVERLAP,
	};
	assert.deepEqual(
		parseSkillRetrievalKnobs({}),
		defaults,
		"unset knobs use defaults",
	);
	for (const [topK, minOverlap, expected] of [
		[" +3 ", "4", { topK: 3, minOverlap: 4 }],
		["0", "-2", { topK: 0, minOverlap: 1 }],
		["-2", "0", { topK: 0, minOverlap: 1 }],
		[
			String(Number.MAX_SAFE_INTEGER),
			String(Number.MAX_SAFE_INTEGER),
			{ topK: SKILL_RETRIEVAL_MAX_TOP_K, minOverlap: Number.MAX_SAFE_INTEGER },
		],
		["0oops", "4", { ...defaults, minOverlap: 4 }],
		["0", "1.9", { ...defaults, topK: 0 }],
		["1e2", "0x10", defaults],
		["9007199254740992", "", defaults],
	] as const) {
		assert.deepEqual(
			parseSkillRetrievalKnobs({
				TEDI_SKILL_RETRIEVAL_TOP_K: topK,
				TEDI_SKILL_RETRIEVAL_MIN_OVERLAP: minOverlap,
			}),
			expected,
			`knobs ${JSON.stringify([topK, minOverlap])}`,
		);
	}
}
