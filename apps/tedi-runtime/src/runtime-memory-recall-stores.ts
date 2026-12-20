import type { SkillSearchEntry } from "./brain/platform-client-skills";
import { logTediSourceFailure } from "./context-failure-log";
import type { RuntimeMemoryHost } from "./runtime-memory";
import { DoSkillGuidanceStore } from "./skill-guidance-store-do";
import {
	buildRetrievalCorpus,
	DoSkillRetrievalCorpusStore,
} from "./skill-retrieval-corpus-store-do";

/** Lazy-load the cached brain digest from DO SQLite (once per instance). */
export async function ensureBrainDigestLoaded(
	this: RuntimeMemoryHost,
): Promise<void> {
	if (this.brainDigestLoaded) return;
	try {
		this.brainDigest = await this.getBrainDigestStore().load();
	} catch (err) {
		logTediSourceFailure("brain_digest", "load", err);
		this.brainDigest = null;
	}
	this.brainDigestLoaded = true;
}

export function getSkillGuidanceStore(
	this: RuntimeMemoryHost,
): DoSkillGuidanceStore {
	if (!this.skillGuidanceStore) {
		this.skillGuidanceStore = new DoSkillGuidanceStore(this.getSqlRunner());
	}
	return this.skillGuidanceStore;
}

/** Lazy-load the cached skill guidance text from DO SQLite (once per instance). */
export function ensureSkillGuidanceLoaded(this: RuntimeMemoryHost): void {
	if (this.skillGuidanceLoaded) return;
	try {
		const cached = this.getSkillGuidanceStore().load();
		this.skillGuidanceText = cached?.text ?? null;
	} catch (err) {
		logTediSourceFailure("skill_guidance", "load", err);
		this.skillGuidanceText = null;
	}
	this.skillGuidanceLoaded = true;
}

export function getRetrievalCorpusStore(
	this: RuntimeMemoryHost,
): DoSkillRetrievalCorpusStore {
	if (!this.retrievalCorpusStore) {
		this.retrievalCorpusStore = new DoSkillRetrievalCorpusStore(
			this.getSqlRunner(),
		);
	}
	return this.retrievalCorpusStore;
}

/** Lazy-load the cached retrieval corpus from DO SQLite (once per instance). */
export function ensureRetrievalCorpusLoaded(this: RuntimeMemoryHost): void {
	if (this.retrievalCorpusLoaded) return;
	try {
		const cached = this.getRetrievalCorpusStore().load();
		this.retrievalCorpus = cached?.skills ?? null;
	} catch (err) {
		logTediSourceFailure("skill_retrieval", "load", err);
		this.retrievalCorpus = null;
	}
	this.retrievalCorpusLoaded = true;
}

/**
 * Persist the act-time retrieval corpus projected from the org-readable
 * skill rows (see `buildRetrievalCorpus` — injectable lifecycles only,
 * capped content). Fed by the SAME `listSkillsForTedi` read that builds the
 * guidance block, on the same 4-hour refresh. Fail-soft: a persist failure
 * never breaks guidance or the turn.
 */
export function cacheRetrievalCorpus(
	this: RuntimeMemoryHost,
	entries: SkillSearchEntry[],
): void {
	try {
		const corpus = buildRetrievalCorpus(entries);
		// Fingerprint gate (mirrors the guidance store's): the guidance builder
		// runs per turn for tedis with no tedi-owned skills, so skip the SQLite
		// rewrite when the projected corpus is byte-identical to the cached one.
		if (
			!this.retrievalCorpusLoaded ||
			JSON.stringify(this.retrievalCorpus) !== JSON.stringify(corpus)
		) {
			this.getRetrievalCorpusStore().save(corpus);
		}
		this.retrievalCorpus = corpus;
		this.retrievalCorpusLoaded = true;
	} catch (err) {
		logTediSourceFailure("skill_retrieval", "cache", err);
	}
}
