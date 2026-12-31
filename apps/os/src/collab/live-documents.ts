import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import type { Node as DocNode, Schema } from "@tiptap/pm/model";
import type { Step as DocStep } from "@tiptap/pm/transform";
import type { LiveSavedFile, LiveSteps, LiveView } from "./live-document";
import type { OtAuthorityStorage } from "./ot/ot-authority-types";

/**
 * The workspace room's copies of the documents its members have open.
 *
 * A copy is a document and the steps that lead to it, in one order for
 * everyone. A tab sends steps made on the newest version it knows; steps made
 * on an older one are refused, and the tab moves them behind what it missed
 * and sends them again (`./doc-steps`).
 *
 *   copy:<outputId>:meta      newest version, saved revision, base version
 *   copy:<outputId>:base:<n>  the document at the base version, in parts
 *   copy:<outputId>:file:<n>  the saved file, while the copy holds more than it
 *   copy:<outputId>:s:<v>:<n> steps taken in at version <v>, in parts
 *
 * Writes are enqueued and not awaited, like the OT authority's: the Durable
 * Object's output gate holds the replies and broadcasts until they commit.
 */

interface Meta {
	epoch: string;
	/** The version the copy started at. */
	from: number;
	version: number;
	revision: number;
	revisionId: string | null;
	savedVersion: number;
	otherSave?: LiveView["otherSave"];
	baseVersion: number;
	/** How many parts each has in storage. */
	baseParts: number;
	fileParts: number;
}
interface LiveDocument extends Meta {
	base: DocNode;
	node: DocNode;
	rows: LiveSteps[];
	keys: Set<string>;
	/** The saved file, while it is not the copy at `savedVersion`. */
	file: DocNode | null;
}

/** Tools for the document's structure, loaded by the first file that needs them. */
interface Tools {
	schema: Schema;
	Step: typeof import("@tiptap/pm/transform").Step;
	EditorState: typeof import("@tiptap/pm/state").EditorState;
	steps: typeof import("@tedix/document-model/steps");
	hasSuggestions: typeof import("@tedix/document-model/suggestion-marks").hasSuggestions;
}
let tools: Promise<Tools> | undefined;
const loadTools = () =>
	(tools ??= Promise.all([
		import("@tedix/document-model/schema"),
		import("@tiptap/pm/transform"),
		import("@tiptap/pm/state"),
		import("@tedix/document-model/steps"),
		import("@tedix/document-model/suggestion-marks"),
	]).then(
		([
			{ documentSchema },
			{ Step },
			{ EditorState },
			steps,
			{ hasSuggestions },
		]) => ({
			schema: documentSchema(),
			Step,
			EditorState,
			steps,
			hasSuggestions,
		}),
	));

/** Below the 2 MiB a stored value may hold, also when every character is wide. */
const PART_CHARS = 500_000;
/** Steps kept behind the saved copy, for tabs that were away. */
const KEPT_STEPS = 5_000;
/** How far the copy may run ahead of its stored base. */
const BASE_STEPS = 500;
/** Fewer letters than this in common may be two people's own. */
const SHARED_CHARS = 4;
/** How long others wait for a tab whose steps arrived too late. */
const TURN_MS = 1_000;

export class LiveDocumentTooLargeError extends Error {
	static readonly publicMessage =
		"This document is too large to share live; changes still save normally.";

	constructor() {
		super(LiveDocumentTooLargeError.publicMessage);
	}
}

/** The tab knows nothing of suggested changes and would drop the open ones. */
export class LiveDocumentSuggestedError extends Error {
	static readonly publicMessage =
		"This document has suggested changes. Reload the page to see them.";

	constructor() {
		super(LiveDocumentSuggestedError.publicMessage);
	}
}

const versionKey = (version: number) => String(version).padStart(12, "0");
const contentOf = (node: DocNode) =>
	(node.toJSON() as { content?: OsRichTextNode[] }).content ?? [];

export class LiveDocuments {
	readonly #docs = new Map<string, LiveDocument>();
	readonly #turns = new Map<string, { peer: number; until: number }>();

	constructor(private readonly storage: OtAuthorityStorage) {}

	#parse({ schema }: Tools, nodes: OsRichTextNode[]): DocNode {
		return schema.nodeFromJSON({
			type: "doc",
			content: nodes.length ? nodes : [{ type: "paragraph" }],
		});
	}

	/** Store a value in parts, in place of one that had `old` parts. */
	#put(key: string, value: unknown, old = 0): number {
		const text = value === null ? "" : JSON.stringify(value);
		const parts = Math.ceil(text.length / PART_CHARS);
		for (let part = 0; part < parts; part++)
			void this.storage.put(
				`${key}:${part}`,
				text.slice(part * PART_CHARS, (part + 1) * PART_CHARS),
			);
		for (let part = parts; part < old; part++)
			void this.storage.delete(`${key}:${part}`);
		return parts;
	}

	#writeMeta(outputId: string, doc: LiveDocument): void {
		const { base: _base, node: _node, rows: _rows, keys: _keys, ...rest } = doc;
		const { file: _file, ...meta } = rest;
		void this.storage.put(`copy:${outputId}:meta`, meta satisfies Meta);
	}

	async #load(outputId: string): Promise<LiveDocument | null> {
		const cached = this.#docs.get(outputId);
		if (cached) return cached;
		const kit = await loadTools();
		const prefix = `copy:${outputId}:`;
		const records = await this.storage.list<unknown>({ prefix });
		const meta = records.get(`${prefix}meta`) as Meta | undefined;
		if (!meta) return this.#docs.get(outputId) ?? null;
		const doc = this.#restore(kit, meta, records, prefix);
		// Another message may have loaded it while this one waited.
		const raced = this.#docs.get(outputId);
		if (raced) return raced;
		this.#docs.set(outputId, doc);
		return doc;
	}

	#restore(
		kit: Tools,
		meta: Meta,
		records: Map<string, unknown>,
		prefix: string,
	): LiveDocument {
		const read = <T>(key: string, parts = Number.POSITIVE_INFINITY) => {
			let text = "";
			for (let part = 0; part < parts; part++) {
				const value = records.get(`${prefix}${key}:${part}`);
				if (typeof value !== "string") break;
				text += value;
			}
			return text ? (JSON.parse(text) as T) : null;
		};
		const base = this.#parse(
			kit,
			read<OsRichTextNode[]>("base", meta.baseParts) ?? [],
		);
		const rows = [...records.keys()]
			.filter((key) => key.startsWith(`${prefix}s:`) && key.endsWith(":0"))
			.sort()
			.map((key) => read<LiveSteps>(key.slice(prefix.length, -2))!);
		const file = read<OsRichTextNode[]>("file", meta.fileParts);
		const doc: LiveDocument = {
			...meta,
			base,
			node: base,
			rows,
			keys: new Set(rows.flatMap((row) => row.steps.map((step) => step.k))),
			file: file && this.#parse(kit, file),
		};
		doc.node = this.#at(kit, doc, meta.version);
		return doc;
	}

	/** The document as it was at `version`, which is not before its base. */
	#at(kit: Tools, doc: LiveDocument, version: number): DocNode {
		let node = doc.base;
		for (const row of doc.rows) {
			if (row.version < doc.baseVersion || row.version >= version) continue;
			node = this.#apply(kit, node, row.steps);
		}
		return node;
	}

	/** The document after these steps; throws when one does not fit. */
	#apply(
		{ schema, Step }: Tools,
		node: DocNode,
		steps: LiveSteps["steps"],
	): DocNode {
		for (const { s } of steps) {
			const { doc, failed } = Step.fromJSON(schema, s).apply(node);
			if (!doc) throw new Error(failed ?? "Invalid step");
			node = doc;
		}
		return node;
	}

	#seed(
		kit: Tools,
		nodes: OsRichTextNode[],
		{ revision, revisionId }: { revision: number; revisionId: string | null },
	): LiveDocument {
		const node = this.#parse(kit, nodes);
		// Every copy counts from its own start, so that a save made from another
		// copy, such as one before this, is not taken for a save of this one.
		const version = 1 + Math.floor(Math.random() * 1e11);
		return {
			epoch: crypto.randomUUID(),
			from: version,
			version,
			revision,
			revisionId,
			savedVersion: version,
			baseVersion: version,
			baseParts: 0,
			fileParts: 0,
			base: node,
			node,
			rows: [],
			keys: new Set(),
			file: null,
		};
	}

	/** The saved revision the room's copy holds, if there is a copy. */
	async revision(outputId: string): Promise<number | null> {
		return (await this.#load(outputId))?.revision ?? null;
	}

	#putBase(outputId: string, doc: LiveDocument): void {
		doc.baseParts = this.#put(
			`copy:${outputId}:base`,
			contentOf(doc.base),
			doc.baseParts,
		);
	}

	/**
	 * The room's copy of a file, started from the tab's saved revision when the
	 * room has none. A newer saved revision than the room knows is taken in
	 * first. A tab that was here before gets the steps it missed.
	 */
	async join(
		outputId: string,
		offer: LiveSavedFile,
		at?: { epoch: string; version: number },
	): Promise<{ view: LiveView; taken: LiveSteps | null; moved: boolean }> {
		const kit = await loadTools();
		let doc = await this.#load(outputId);
		if (!doc) {
			if (JSON.stringify(offer.nodes).length > OS_OUTPUT_CONTENT_MAX_BYTES)
				throw new LiveDocumentTooLargeError();
			doc = this.#seed(kit, offer.nodes, offer);
			this.#docs.set(outputId, doc);
			this.#putBase(outputId, doc);
			this.#writeMeta(outputId, doc);
		}
		if (!offer.suggestions && kit.hasSuggestions(doc.node))
			throw new LiveDocumentSuggestedError();
		const moved = offer.revision > doc.revision;
		const taken = this.#take(kit, outputId, doc, offer);
		const missed =
			at?.epoch === doc.epoch && at.version <= doc.version
				? doc.rows.filter(({ version }) => version >= at.version)
				: null;
		const { epoch, version, revision, revisionId, savedVersion } = doc;
		return {
			taken,
			moved: moved || !!taken,
			view: {
				epoch,
				version,
				revision,
				revisionId,
				savedVersion,
				...(at &&
				at.epoch !== epoch &&
				doc.otherSave &&
				doc.otherSave.revision <= revision
					? { otherSave: doc.otherSave }
					: {}),
				...(missed && (missed[0]?.version ?? version) === at!.version
					? { rows: missed }
					: { nodes: contentOf(doc.node) }),
				...(at && at.epoch !== epoch
					? {
							since: {
								version: doc.baseVersion,
								nodes: contentOf(doc.base),
								rows: doc.rows.filter((row) => row.version >= doc.baseVersion),
							},
						}
					: {}),
			},
		};
	}

	/** Add a tab's steps. Refused when they were made on an older version. */
	async apply(
		outputId: string,
		sent: LiveSteps & { epoch: string },
		peer: number,
		now: number,
	): Promise<{ ok: boolean; version: number; row?: LiveSteps } | null> {
		const doc = await this.#load(outputId);
		if (!doc || sent.epoch !== doc.epoch) return null;
		const kit = await loadTools();
		const turn = this.#turns.get(outputId);
		const waits = turn && turn.peer !== peer && now < turn.until;
		if (sent.version !== doc.version) {
			// Someone else was faster. The others now wait until this tab had its
			// turn, or a person on a slow connection could never add anything.
			if (!waits) this.#turns.set(outputId, { peer, until: now + TURN_MS });
			return { ok: false, version: doc.version };
		}
		if (waits) return { ok: false, version: doc.version };
		if (turn?.peer === peer) this.#turns.delete(outputId);
		if (sent.steps.some(({ k }) => doc.keys.has(k))) return null;
		let node: DocNode;
		try {
			node = this.#apply(kit, doc.node, sent.steps);
		} catch {
			return null;
		}
		return {
			ok: true,
			version: doc.version + sent.steps.length,
			row: this.#append(outputId, doc, sent.steps, node),
		};
	}

	#append(
		outputId: string,
		doc: LiveDocument,
		steps: LiveSteps["steps"],
		node: DocNode,
	): LiveSteps {
		const row: LiveSteps = { version: doc.version, steps };
		doc.rows.push(row);
		for (const { k } of steps) doc.keys.add(k);
		doc.version += steps.length;
		doc.node = node;
		this.#put(`copy:${outputId}:s:${versionKey(row.version)}`, row);
		this.#writeMeta(outputId, doc);
		return row;
	}

	/** A tab reports a revision that was saved without the room. */
	async takeSaved(
		outputId: string,
		saved: LiveSavedFile,
	): Promise<{ doc: Meta; taken: LiveSteps | null; moved: boolean } | null> {
		const kit = await loadTools();
		const doc = await this.#load(outputId);
		if (!doc || (!saved.suggestions && kit.hasSuggestions(doc.node)))
			return null;
		const moved = saved.revision > doc.revision;
		const taken = this.#take(kit, outputId, doc, saved);
		return { doc, taken, moved: moved || !!taken };
	}

	/**
	 * Bring a file saved outside the room into its copy: what changed in the
	 * file since the last saved copy goes behind the steps taken in meanwhile.
	 * Every tab may report the same revision; only the first counts.
	 */
	#take(
		kit: Tools,
		outputId: string,
		doc: LiveDocument,
		saved: LiveSavedFile,
	): LiveSteps | null {
		if (saved.revision < doc.revision) return null;
		const { EditorState, Step, schema, steps: tool } = kit;
		const file = this.#parse(kit, saved.nodes);
		// A copy that does not read like the file it was marked as saved in would
		// show, and then save, an older text.
		if (
			saved.revision === doc.revision &&
			(doc.file ?? this.#at(kit, doc, doc.savedVersion)).eq(file)
		)
			return null;
		const { version: from, before, exact } = this.#madeFrom(kit, doc, file);
		if (exact) {
			// The file is this copy as it was: a save whose report never came.
			doc.revision = saved.revision;
			doc.revisionId = saved.revisionId;
			doc.savedVersion = Math.max(doc.savedVersion, from);
			this.#setFile(outputId, doc, null);
			this.#writeMeta(outputId, doc);
			return null;
		}
		let state = EditorState.create({
			doc: before,
			plugins: tool.sharedEditing(),
		});
		const tr = state.tr;
		for (const step of tool.stepsBetween(before, file)) tr.step(step);
		state = state.apply(tr);
		const newer: { k: string; step: DocStep }[] =
			before === doc.file
				? tool
						.stepsBetween(before, doc.node)
						.map((step, index) => ({ k: `file:${index}`, step }))
				: doc.rows
						.filter((row) => row.version >= from)
						.flatMap((row) =>
							row.steps.map(({ k, s }) => ({
								k,
								step: Step.fromJSON(schema, s),
							})),
						);
		if (newer.length) {
			const { tr: behind, putBack } = tool.receiveSteps(
				state,
				newer.map(({ step }) => step),
				newer.map(({ k }) => k),
			);
			state = state.apply(behind);
			if (putBack) state = state.apply(putBack(state));
		}
		const steps = tool.unsentSteps(state).map((step) => ({
			k: tool.stepKey(step)!,
			s: step.toJSON() as LiveSteps["steps"][number]["s"],
		}));
		const row = steps.length
			? this.#append(outputId, doc, steps, this.#apply(kit, doc.node, steps))
			: null;
		doc.revision = saved.revision;
		doc.revisionId = saved.revisionId;
		const same = doc.node.eq(file);
		if (same) doc.savedVersion = doc.version;
		this.#setFile(outputId, doc, same ? null : file);
		this.#writeMeta(outputId, doc);
		return row;
	}

	/**
	 * The copy a file saved outside the room was made from. That is the last
	 * saved one, unless the file holds all the words the room was given since:
	 * a tab that lost the room saves on its own, and they must not count twice.
	 *
	 * What such a tab adds goes behind the words it was given. A file with more
	 * in front of some of them, or in between, only happens to end alike: "Sept"
	 * became "September" here and "Sept or December" there.
	 */
	#madeFrom(
		kit: Tools,
		doc: LiveDocument,
		file: DocNode,
	): { version: number; before: DocNode; exact: boolean } {
		let version = Math.max(doc.savedVersion, doc.baseVersion);
		let node = this.#at(kit, doc, version);
		let least =
			(kit.steps.added(node, file) ?? Number.POSITIVE_INFINITY) - SHARED_CHARS;
		let found = { version, before: doc.file ?? node, exact: node.eq(file) };
		let words: { from: number; to: number }[] = [];
		for (const row of doc.rows) {
			if (row.version < version) continue;
			for (const { s } of row.steps) {
				const step = kit.Step.fromJSON(kit.schema, s);
				const map = step.getMap();
				words = words.map(({ from, to }) => ({
					from: map.map(from, 1),
					to: map.map(to, -1),
				}));
				map.forEach((_from, _to, from, to) => void words.push({ from, to }));
			}
			node = this.#apply(kit, node, row.steps);
			version = row.version + row.steps.length;
			const more = kit.steps.addition(node, file);
			if (!more) continue;
			const { at, size } = more;
			if (size > 0 && (found.exact || size > least)) continue;
			if (
				size > 0 &&
				node.resolve(at).parent.inlineContent &&
				words.some(({ from, to }) => from <= at && at < to)
			)
				continue;
			found = { version, before: node, exact: size === 0 };
			least = size;
		}
		return found;
	}

	#setFile(outputId: string, doc: LiveDocument, file: DocNode | null): void {
		doc.file = file;
		doc.fileParts = this.#put(
			`copy:${outputId}:file`,
			file && contentOf(file),
			doc.fileParts,
		);
	}

	/**
	 * The room's copy at `seq` is in the file as `revision`. A late or repeated
	 * report cannot move the room's record back.
	 */
	async stamp(
		outputId: string,
		input: { revision: number; revisionId: string | null; seq: number },
		source: "api" | "tab" = "tab",
	): Promise<Meta | null> {
		const kit = await loadTools();
		const doc = await this.#load(outputId);
		if (!doc) return null;
		if (input.seq < doc.from || input.seq > doc.version) {
			// The file will come in separately. Keep its origin even after a
			// local save advances the revision, for the old window's next join.
			if (source === "api" && input.revision > (doc.otherSave?.revision ?? 0)) {
				doc.otherSave = { revision: input.revision, seq: input.seq };
				this.#writeMeta(outputId, doc);
			}
			return null;
		}
		if (
			input.revision < doc.revision ||
			(input.revision === doc.revision && input.seq <= doc.savedVersion)
		)
			return null;
		doc.revision = input.revision;
		doc.revisionId = input.revisionId;
		doc.savedVersion = Math.max(doc.savedVersion, input.seq);
		this.#setFile(outputId, doc, null);
		if (doc.savedVersion - doc.baseVersion > BASE_STEPS)
			this.#moveBase(kit, outputId, doc);
		this.#writeMeta(outputId, doc);
		return doc;
	}

	/** Start from the saved copy, and forget steps nobody can still ask for. */
	#moveBase(kit: Tools, outputId: string, doc: LiveDocument): void {
		// A row is taken in whole, so the base sits between two rows.
		const version = doc.rows.findLast(
			(row) => row.version <= doc.savedVersion,
		)!.version;
		doc.base = this.#at(kit, doc, version);
		doc.baseVersion = version;
		this.#putBase(outputId, doc);
		const oldest = Math.min(version, doc.version - KEPT_STEPS);
		for (const row of doc.rows)
			if (row.version < oldest) {
				this.#put(
					`copy:${outputId}:s:${versionKey(row.version)}`,
					null,
					Math.ceil(JSON.stringify(row).length / PART_CHARS),
				);
				for (const { k } of row.steps) doc.keys.delete(k);
			}
		doc.rows = doc.rows.filter((row) => row.version >= oldest);
	}
}
