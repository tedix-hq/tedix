// @vitest-environment node
// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { describe, expect, it } from "vite-plus/test";
import type { CollabVerifiedIdentity } from "../presence";
import {
	applyCodeChange,
	type CodeChange,
	type CodeContent,
	diffFiles,
	transformCodeChange,
} from "./code-change";
import { OtAuthority } from "./authority";
import type {
	CanonicalStamp,
	OtAuthorityDeps,
	OtAuthorityStorage,
	OtPrefetch,
	OtStreamState,
	PreparedAdoption,
} from "./ot-authority-types";
import {
	MATERIALIZE_THRESHOLD_ROWS,
	RETIRED_ROW_TTL_MS,
} from "./ot-stream-window";
import { adoptCanonicalSynchronously } from "./ot-canonical";
import {
	type CodeChangeRow,
	type CodeChangeSubmission,
	selectUnappliedRows,
} from "./wire";

const ADA: CollabVerifiedIdentity = {
	key: "opaque-ada",
	displayName: "Ada",
	kind: "human",
	role: "owner",
	verified: true,
};
const GRACE: CollabVerifiedIdentity = {
	key: "opaque-grace",
	displayName: "Grace",
	kind: "human",
	role: "member",
	verified: true,
};

/** Rooms sync a single file today; the path mirrors `COLLAB_DOC_PATH`. */
const PATH = "content";

function doc(text: string): CodeContent {
	return new Map([[PATH, text]]);
}

function textOf(content: CodeContent): string {
	return content.get(PATH) ?? "";
}

/** The change a client would submit to turn `before` into `after`. */
function edit(before: string, after: string): CodeChange {
	return diffFiles(doc(before), doc(after));
}

interface Harness {
	authority: OtAuthority;
	deps: OtAuthorityDeps;
	values: Map<string, unknown>;
	broadcast: CodeChangeRow[];
	/**
	 * Intercepts the next `storage.get(key)`. `entered` resolves once that read is actually in
	 * flight, and `release` lets it finish -- so a test can open a precise window between the two.
	 */
	holdNextGet: (key: string) => { entered: Promise<void>; release: () => void };
	/** Jump the injected clock forward, so the retention horizon can be crossed deterministically. */
	advanceClock: (ms: number) => void;
	/** Every key the authority has hard-deleted, in order. */
	deleted: string[];
}

function harness(values = new Map<string, unknown>()): Harness {
	const broadcast: CodeChangeRow[] = [];
	const deleted: string[] = [];
	const holds = new Map<string, { entered: () => void; gate: Promise<void> }>();
	let clock = 1_700_000_000_000;

	const storage: OtAuthorityStorage = {
		// DO storage serializes; round-tripping through JSON keeps the tests honest about what
		// actually comes back after a hibernation wake (and exercises `parseCodeChangeRow`).
		get: async <T>(key: string) => {
			const hold = holds.get(key);
			if (hold !== undefined) {
				holds.delete(key);
				hold.entered();
				await hold.gate;
			}
			const value = values.get(key);
			return value === undefined
				? undefined
				: (JSON.parse(JSON.stringify(value)) as T);
		},
		list: async <T>({ prefix }: { prefix: string }) => {
			const out = new Map<string, T>();
			for (const key of [...values.keys()].sort()) {
				if (!key.startsWith(prefix)) continue;
				out.set(key, JSON.parse(JSON.stringify(values.get(key))) as T);
			}
			return out;
		},
		put: async (key: string, value: unknown) => {
			values.set(key, value);
		},
		delete: async (key: string) => {
			deleted.push(key);
			values.delete(key);
		},
	};

	const deps: OtAuthorityDeps = {
		storage,
		broadcast: (row) => void broadcast.push(row),
		now: () => (clock += 1),
	};

	return {
		authority: new OtAuthority(deps),
		deps,
		values,
		broadcast,
		deleted,
		advanceClock: (ms) => {
			clock += ms;
		},
		holdNextGet: (key) => {
			let release = (): void => {};
			let entered = (): void => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const reached = new Promise<void>((resolve) => {
				entered = resolve;
			});
			holds.set(key, { entered, gate });
			return { entered: reached, release };
		},
	};
}

/**
 * The grounding stamp a seed carries: which canonical revision the seeded content is. Every seed
 * states one, because a base whose grounding is unknown is exactly the state that let a commit
 * pin its compare-and-swap to a revision the room had never seen.
 */
const CANON: CanonicalStamp = { revision: 1, revisionId: "rev-1" };

/** A newer canonical revision, as `adoptCanonical` is offered one. */
function canonicalAt(revision: number): CanonicalStamp {
	return { revision, revisionId: `rev-${revision}` };
}

async function seeded(
	text: string,
	canonical: CanonicalStamp = CANON,
): Promise<Harness> {
	const h = harness();
	expect(await h.authority.seed(doc(text), canonical)).toEqual({
		seeded: true,
	});
	return h;
}

/** An adoption offer, with the identity the server-authored row is attributed to. */
function offer(
	canonical: CanonicalStamp,
	text: string,
	force = false,
): PreparedAdoption {
	return { canonical, files: doc(text), author: ADA, force };
}

/**
 * A prefetch as a span receives one. The span tests below carry no live rows, so the base is the
 * content unless a case says otherwise -- `baseFiles` is what a span re-folds from when it needs
 * the content at a revision other than head.
 */
function prefetch(partial: {
	generation?: number;
	revision: number;
	baseRevision: number;
	content: CodeContent | null;
	baseFiles?: [string, string][];
}): OtPrefetch {
	return {
		generation: partial.generation ?? 0,
		revision: partial.revision,
		baseRevision: partial.baseRevision,
		baseFiles: partial.baseFiles ?? [...(partial.content ?? [])],
		content: partial.content,
	};
}

function submission(
	partial: Partial<CodeChangeSubmission> & { change: CodeChange },
): CodeChangeSubmission {
	return {
		generation: 0,
		revision: 0,
		clientId: "cli-a",
		seq: 1,
		...partial,
	};
}

// =======================================================================================

describe("OtAuthority.submit", () => {
	it("transforms a submission based on a stale revision over the rows since it", async () => {
		const h = await seeded("hello\n");
		// Ada appends at the end, twice.
		await h.authority.submit(
			submission({ change: edit("hello\n", "hello\nada1\n") }),
			ADA,
		);
		await h.authority.submit(
			submission({
				revision: 1,
				seq: 2,
				change: edit("hello\nada1\n", "hello\nada1\nada2\n"),
			}),
			ADA,
		);

		// Grace never saw either row: she still believes the document is "hello\n" and inserts at
		// the front. Her change must land at the front of the current head, not clobber Ada's rows.
		const result = await h.authority.submit(
			submission({
				revision: 0,
				clientId: "cli-b",
				change: edit("hello\n", "grace\nhello\n"),
			}),
			GRACE,
		);

		expect(result).toMatchObject({ ok: true, revision: 3 });
		expect(textOf(await h.authority.content())).toBe(
			"grace\nhello\nada1\nada2\n",
		);
	});

	it("rejects a change that cannot apply to the content it was transformed onto", async () => {
		const h = await seeded("hello\n");
		// An edit whose before-length (3) does not match the document (6). Schema-valid, so it
		// reaches the content stage -- which is exactly what stage 2 is for.
		expect(
			await h.authority.submit(
				submission({ change: [[PATH, { edit: [[3, "x"]] }]] }),
				ADA,
			),
		).toMatchObject({ ok: false, code: "malformed" });
		expect(await h.authority.head()).toEqual({ generation: 0, revision: 0 });
	});
});

// =======================================================================================

describe("dedupe", () => {
	it("acknowledges a retry with its recorded landing spot without re-applying", async () => {
		const h = await seeded("one\n");
		const first = submission({ change: edit("one\n", "xone\n") });

		const ack = await h.authority.submit(first, ADA);
		expect(ack).toEqual({
			ok: true,
			duplicate: false,
			generation: 0,
			revision: 1,
		});
		expect(await h.authority.submit(first, ADA)).toEqual({
			ok: true,
			duplicate: true,
			generation: 0,
			revision: 1,
		});
		expect(await h.authority.head()).toEqual({ generation: 0, revision: 1 });
		expect(textOf(await h.authority.content())).toBe("xone\n");
		expect(h.broadcast).toHaveLength(1);
	});

	it("scopes records to the authenticated user, not to the public clientId", async () => {
		const h = await seeded("one\n");
		// `clientId` rides the broadcast echo, so Grace can see -- and reuse -- Ada's.
		await h.authority.submit(
			submission({ clientId: "shared", change: edit("one\n", "xone\n") }),
			ADA,
		);

		const graces = await h.authority.submit(
			submission({
				revision: 1,
				clientId: "shared",
				change: edit("xone\n", "xone\ngrace\n"),
			}),
			GRACE,
		);

		// Grace's seq 1 is a fresh first change under her own record: it applies, and it neither
		// consumed nor advanced Ada's.
		expect(graces).toMatchObject({ ok: true, duplicate: false, revision: 2 });
		expect(textOf(await h.authority.content())).toBe("xone\ngrace\n");
		expect(
			await h.authority.submit(
				submission({
					revision: 2,
					clientId: "shared",
					seq: 2,
					change: edit("xone\ngrace\n", "xone\ngrace\nada\n"),
				}),
				ADA,
			),
		).toMatchObject({ ok: true, revision: 3 });
	});

	it("keeps recognizing a retry after the room is rehydrated from storage", async () => {
		const h = await seeded("one\n");
		const first = submission({ change: edit("one\n", "xone\n") });
		const ack = await h.authority.submit(first, ADA);

		// A hibernation wake: a brand-new authority over the same durable state. Dedupe records are
		// never pruned, so the retry is still recognized rather than applied a second time.
		const woken = harness(h.values);
		expect(await woken.authority.submit(first, ADA)).toEqual({
			...ack,
			duplicate: true,
		});
		expect(await woken.authority.head()).toEqual({
			generation: 0,
			revision: 1,
		});
		expect(textOf(await woken.authority.content())).toBe("xone\n");
		expect(woken.broadcast).toHaveLength(0);
	});
});

// =======================================================================================

describe("convergence", () => {
	/**
	 * A client replica: the two-buffer model the wire protocol assumes. It applies its own edit
	 * optimistically, keeps it pending until the server echoes it, and rebases the pending change
	 * over every foreign row that arrives meanwhile -- the mirror image of the server's transform.
	 */
	class Replica {
		content: CodeContent;
		applied = { generation: 0, revision: 0 };
		pending: CodeChange | null = null;
		seq = 0;

		constructor(
			readonly clientId: string,
			text: string,
		) {
			this.content = doc(text);
		}

		propose(after: string): CodeChangeSubmission {
			const change = edit(textOf(this.content), after);
			this.content = applyCodeChange(this.content, change);
			this.pending = change;
			this.seq += 1;
			return {
				generation: this.applied.generation,
				revision: this.applied.revision,
				clientId: this.clientId,
				seq: this.seq,
				change,
			};
		}

		receive(rows: readonly CodeChangeRow[]): void {
			const pending = selectUnappliedRows(this.applied, rows);
			expect(pending).not.toBeNull();
			for (const row of pending!) {
				if (row.submission?.clientId === this.clientId) {
					// Our own change coming back: already applied locally, and the server's stored
					// change is exactly our rebased pending one.
					this.pending = null;
				} else if (this.pending === null) {
					this.content = applyCodeChange(this.content, row.change);
				} else {
					const { a, b } = transformCodeChange(row.change, this.pending);
					this.content = applyCodeChange(this.content, a);
					this.pending = b;
				}
				this.applied = { generation: row.generation, revision: row.revision };
			}
		}
	}

	it("brings two concurrent clients to a byte-identical document", async () => {
		const h = await seeded("hello\n");
		const ada = new Replica("cli-ada", "hello\n");
		const grace = new Replica("cli-grace", "hello\n");

		// Both edit the same revision, in different places, before seeing each other's change.
		const adaSubmission = ada.propose("hello\nada\n");
		const graceSubmission = grace.propose("grace\nhello\n");

		expect(await h.authority.submit(adaSubmission, ADA)).toMatchObject({
			ok: true,
			revision: 1,
		});
		expect(await h.authority.submit(graceSubmission, GRACE)).toMatchObject({
			ok: true,
			revision: 2,
		});

		// Every subscriber sees the same rows in the same order.
		ada.receive(h.broadcast);
		grace.receive(h.broadcast);

		const server = textOf(await h.authority.content());
		expect(textOf(ada.content)).toBe(server);
		expect(textOf(grace.content)).toBe(server);
		expect(server).toBe("grace\nhello\nada\n");
		expect(ada.pending).toBeNull();
		expect(grace.pending).toBeNull();
	});
});

// =======================================================================================

describe("the synchronous span", () => {
	it("re-resolves rather than appending onto content that moved during the prefetch", async () => {
		const h = await seeded("hello\n");
		await h.authority.head(); // rehydrate first, so only the prefetch is in flight below

		// Ada's prefetch is held open. Grace's whole submission lands inside that window, so what
		// Ada prefetched no longer describes head. If the span used it anyway, Ada's row would be
		// computed against content the server never had and the document would diverge.
		const hold = h.holdNextGet("ot:base");
		const adaResult = h.authority.submit(
			submission({ change: edit("hello\n", "hello\nada\n") }),
			ADA,
		);
		await hold.entered;
		expect(
			await h.authority.submit(
				submission({
					clientId: "cli-b",
					change: edit("hello\n", "grace\nhello\n"),
				}),
				GRACE,
			),
		).toMatchObject({ ok: true, revision: 1 });
		hold.release();

		expect(await adaResult).toMatchObject({ ok: true, revision: 2 });
		expect(textOf(await h.authority.content())).toBe("grace\nhello\nada\n");
		expect(h.broadcast.map((row) => row.revision)).toEqual([1, 2]);
	});
});

// =======================================================================================

describe("bounds and durability", () => {
	it("rebuilds head, content, and rows from storage after a hibernation wake", async () => {
		const h = await seeded("hello\n");
		await h.authority.submit(
			submission({ change: edit("hello\n", "hello\nada\n") }),
			ADA,
		);
		await h.authority.submit(
			submission({
				revision: 1,
				clientId: "cli-b",
				change: edit("hello\nada\n", "grace\nhello\nada\n"),
			}),
			GRACE,
		);

		const woken = harness(h.values);
		expect(await woken.authority.head()).toEqual({
			generation: 0,
			revision: 2,
		});
		expect(textOf(await woken.authority.content())).toBe("grace\nhello\nada\n");
		expect(
			(await woken.authority.rowsSince({ generation: 0, revision: 0 }))?.map(
				(row) => row.revision,
			),
		).toEqual([1, 2]);
		// The woken room keeps extending the same stream.
		expect(
			await woken.authority.submit(
				submission({
					revision: 2,
					clientId: "cli-c",
					change: edit("grace\nhello\nada\n", "grace\nhello\nada\nlast\n"),
				}),
				ADA,
			),
		).toMatchObject({ ok: true, revision: 3 });
	});

	it("refuses to seed when a submission lands inside the base read", async () => {
		const h = harness();
		await h.authority.head(); // rehydrate first, so only the seed's base read is in flight

		// The seed's `ot:base` read is held open, and a submission lands inside that window on the
		// still-unseeded room -- so it is transformed and content-validated against the empty base.
		// A seed whose "nothing accepted yet" guard sat on the far side of its own read would now
		// write the base underneath that accepted row: `content()` becomes a fold over content the
		// server never had (and an `edit`-bearing row would throw outright).
		const hold = h.holdNextGet("ot:base");
		const seeding = h.authority.seed(
			new Map([
				[PATH, "seeded\n"],
				["other.txt", "unrelated\n"],
			]),
			CANON,
		);
		await hold.entered;
		expect(
			await h.authority.submit(
				submission({ change: [[PATH, { set: "typed\n" }]] }),
				ADA,
			),
		).toMatchObject({ ok: true, revision: 1 });
		hold.release();

		expect(await seeding).toEqual({ seeded: false });
		expect(h.values.get("ot:base")).toBeUndefined();
		expect([...(await h.authority.content())]).toEqual([[PATH, "typed\n"]]);
	});

	it("refuses to reseed a stream that has already accepted a change", async () => {
		const h = await seeded("hello\n");
		expect(await h.authority.seed(doc("other\n"), canonicalAt(2))).toEqual({
			seeded: false,
		});
		await h.authority.submit(
			submission({ change: edit("hello\n", "hello!\n") }),
			ADA,
		);
		expect(await h.authority.seed(doc("other\n"), canonicalAt(2))).toEqual({
			seeded: false,
		});
		// The refused seed moved nothing, the grounding stamp included.
		expect(await h.authority.canonical()).toEqual(CANON);
		expect(textOf(await h.authority.content())).toBe("hello!\n");
	});
});

// =======================================================================================

describe("materialization, retirement, and pruning", () => {
	/**
	 * Drive `count` sequential accepts from one client, each replacing the document with `v<rev>`.
	 * The document stays one short line on purpose: these tests are about the shape of the window,
	 * and a document that grew with it would make a few hundred accepts slow for no extra coverage.
	 */
	async function bump(
		h: Harness,
		count: number,
		clientId = "cli-typer",
	): Promise<void> {
		for (let index = 0; index < count; index += 1) {
			const head = await h.authority.head();
			const before = textOf(await h.authority.content());
			const record = h.values.get(
				`ot:client:${ADA.key.length}:${ADA.key}:${clientId}`,
			) as { seq: number } | undefined;
			const result = await h.authority.submit(
				{
					generation: 0,
					revision: head.revision,
					clientId,
					seq: (record?.seq ?? 0) + 1,
					change: edit(before, `v${head.revision + 1}\n`),
				},
				ADA,
			);
			expect(result).toMatchObject({ ok: true, duplicate: false });
		}
	}

	function storedBase(h: Harness): {
		revision: number;
		files: [string, string][];
	} {
		return h.values.get("ot:base") as {
			revision: number;
			files: [string, string][];
		};
	}

	function rowKeys(h: Harness): string[] {
		return [...h.values.keys()]
			.filter((key) => key.startsWith("ot:row:"))
			.sort();
	}

	it("leaves content identical across the accept that materializes", async () => {
		const h = await seeded("v0\n");
		await bump(h, MATERIALIZE_THRESHOLD_ROWS - 1);
		const before = await h.authority.content();
		expect(storedBase(h).revision).toBe(0);

		await bump(h, 1);

		// The property, stated exactly: materialization is content-preserving. Head content after
		// the materializing accept is the content before it with that one row applied -- nothing
		// dropped by retirement, nothing folded twice by the base having moved underneath.
		const applied = applyCodeChange(before, h.broadcast.at(-1)!.change);
		expect([...(await h.authority.content())]).toEqual([...applied]);
		expect(storedBase(h).revision).toBe(MATERIALIZE_THRESHOLD_ROWS);
	});

	it("transforms a submission based INSIDE the materialized range", async () => {
		// The headline property. Grace went offline at revision 5, the room materialized past her
		// twice while she was gone, and her change must still land -- transformed over every row
		// since, retired ones included -- rather than being rejected as unresolvable.
		const h = await seeded("v0\n");
		await bump(h, 5);
		const graceBase = textOf(await h.authority.content());
		await bump(h, MATERIALIZE_THRESHOLD_ROWS * 2);

		expect(storedBase(h).revision).toBeGreaterThan(5);
		const headBefore = textOf(await h.authority.content());

		const result = await h.authority.submit(
			{
				generation: 0,
				revision: 5,
				clientId: "cli-grace",
				seq: 1,
				change: edit(graceBase, `grace ${graceBase}`),
			},
			GRACE,
		);

		expect(result).toMatchObject({ ok: true, duplicate: false });
		// Her insert was at the very front of her stale document; every row since edited the digits
		// after it, so the correctly rebased change is still an insert at the front of head.
		expect(textOf(await h.authority.content())).toBe(`grace ${headBefore}`);
	});

	it("prunes retired rows only once they are past the TTL, and never a live one", async () => {
		const h = await seeded("v0\n");
		await bump(h, MATERIALIZE_THRESHOLD_ROWS + 2);
		// Everything through 128 is retired, and none of it is old enough to drop yet.
		expect(h.deleted).toEqual([]);
		expect(rowKeys(h)).toHaveLength(MATERIALIZE_THRESHOLD_ROWS + 2);

		h.advanceClock(RETIRED_ROW_TTL_MS + 1);
		await bump(h, 1);

		// Exactly the retired prefix went, and the two live rows stayed: the base does not contain
		// them, so dropping them would drop content.
		expect(h.deleted).toHaveLength(MATERIALIZE_THRESHOLD_ROWS);
		expect(h.deleted[0]).toBe("ot:row:000000000001");
		expect(rowKeys(h)).toEqual([
			`ot:row:${String(MATERIALIZE_THRESHOLD_ROWS + 1).padStart(12, "0")}`,
			`ot:row:${String(MATERIALIZE_THRESHOLD_ROWS + 2).padStart(12, "0")}`,
			`ot:row:${String(MATERIALIZE_THRESHOLD_ROWS + 3).padStart(12, "0")}`,
		]);
		// Content is untouched by the deletion -- the base already held those rows.
		expect(textOf(await h.authority.content())).toBe(
			`v${MATERIALIZE_THRESHOLD_ROWS + 3}\n`,
		);

		// A position inside the pruned range is now a clean, explicit rebuild instruction.
		expect(
			await h.authority.submit(
				{
					generation: 0,
					revision: 5,
					clientId: "cli-late",
					seq: 1,
					change: edit("v5\n", "late v5\n"),
				},
				GRACE,
			),
		).toMatchObject({ ok: false, code: "stream-gone" });
		expect(
			await h.authority.rowsSince({ generation: 0, revision: 5 }),
		).toBeNull();
		// And a position inside the surviving window still transforms.
		expect(
			await h.authority.submit(
				{
					generation: 0,
					revision: MATERIALIZE_THRESHOLD_ROWS + 1,
					clientId: "cli-recent",
					seq: 1,
					change: edit(
						`v${MATERIALIZE_THRESHOLD_ROWS + 1}\n`,
						`recent v${MATERIALIZE_THRESHOLD_ROWS + 1}\n`,
					),
				},
				GRACE,
			),
		).toMatchObject({ ok: true });
	});

	it("does not let pruning reach the dedupe records", async () => {
		const h = await seeded("v0\n");
		await bump(h, MATERIALIZE_THRESHOLD_ROWS + 1);
		const head = await h.authority.head();
		const before = textOf(await h.authority.content());
		const late = {
			generation: 0,
			revision: head.revision,
			clientId: "cli-late",
			seq: 1,
			change: edit(before, `late ${before}`),
		};
		expect(await h.authority.submit(late, GRACE)).toMatchObject({ ok: true });

		h.advanceClock(RETIRED_ROW_TTL_MS * 10);
		await bump(h, 1);
		expect(h.deleted.length).toBeGreaterThan(0);
		expect(h.deleted.every((key) => key.startsWith("ot:row:"))).toBe(true);

		// The record is far older than the retention horizon and must still be there: expiring one
		// would let this delayed retry masquerade as a fresh seq 1 and apply a second time.
		expect(await h.authority.submit(late, GRACE)).toMatchObject({
			ok: true,
			duplicate: true,
		});
		expect(textOf(await h.authority.content())).toBe(
			`v${MATERIALIZE_THRESHOLD_ROWS + 3}\n`,
		);
	});

	it("neither loses nor double-applies a row accepted while another submission is prefetching across a materialization", async () => {
		const h = await seeded("v0\n");
		await bump(h, MATERIALIZE_THRESHOLD_ROWS - 1);
		const staleText = textOf(await h.authority.content());
		expect(storedBase(h).revision).toBe(0);

		// Ada's base read is held open, so her prefetch reflects the pre-materialization world.
		const hold = h.holdNextGet("ot:base");
		const adaResult = h.authority.submit(
			{
				generation: 0,
				revision: MATERIALIZE_THRESHOLD_ROWS - 1,
				clientId: "cli-ada",
				seq: 1,
				change: edit(staleText, `ada ${staleText}`),
			},
			ADA,
		);
		await hold.entered;
		// Grace's accept lands inside that window and is the one that crosses the threshold, so the
		// base moves under Ada's prefetch. If the span trusted it, Ada's change would be applied to
		// content that already contains every row the new base absorbed -- each of them twice.
		await bump(h, 1, "cli-grace");
		expect(storedBase(h).revision).toBe(MATERIALIZE_THRESHOLD_ROWS);
		hold.release();

		expect(await adaResult).toMatchObject({
			ok: true,
			revision: MATERIALIZE_THRESHOLD_ROWS + 1,
		});
		// Grace's row and Ada's row, each applied exactly once, in server order.
		expect(textOf(await h.authority.content())).toBe(
			`ada v${MATERIALIZE_THRESHOLD_ROWS}\n`,
		);
		expect(h.broadcast.at(-1)!.revision).toBe(MATERIALIZE_THRESHOLD_ROWS + 1);
		expect(h.broadcast).toHaveLength(MATERIALIZE_THRESHOLD_ROWS + 1);
	});

	it("survives a hibernation wake mid-materialization", async () => {
		const h = await seeded("v0\n");
		await bump(h, MATERIALIZE_THRESHOLD_ROWS + 4);
		const content = textOf(await h.authority.content());
		const head = await h.authority.head();

		// A brand-new authority over the same durable state: the watermark (carried by the base
		// record), the retired rows, and the base must all come back.
		const woken = harness(h.values);
		expect(await woken.authority.head()).toEqual(head);
		expect(textOf(await woken.authority.content())).toBe(content);

		// Retirement survived: a position inside the materialized range still transforms, and the
		// content fold did not re-apply the rows the base already holds.
		expect(
			await woken.authority.submit(
				{
					generation: 0,
					revision: 4,
					clientId: "cli-woken",
					seq: 1,
					change: edit("v4\n", "woken v4\n"),
				},
				GRACE,
			),
		).toMatchObject({ ok: true, revision: head.revision + 1 });
		expect(textOf(await woken.authority.content())).toBe(`woken ${content}`);
	});
});

// =======================================================================================

describe("OtAuthority.adoptCanonical", () => {
	it("carries an UNEDITED room forward as one server-authored row", async () => {
		const h = await seeded("hello\n", canonicalAt(5));

		const result = await h.authority.adoptCanonical(
			offer(canonicalAt(6), "hello world\n"),
		);

		expect(result).toEqual({
			ok: true,
			effect: "adopted",
			canonical: { revision: 6, revisionId: "rev-6" },
		});
		// A row, not a base swap. Swapping the base would move every replica's ground truth with
		// nothing to tell them; a row reaches every socket through the ordinary broadcast path.
		expect(await h.authority.head()).toEqual({ generation: 0, revision: 1 });
		expect(h.broadcast).toHaveLength(1);
		expect(h.broadcast[0]).toMatchObject({ generation: 0, revision: 1 });
		// Server-authored: no `submission` echo, because no client has a pending edit to retire.
		expect(h.broadcast[0]?.submission).toBeUndefined();
		expect(h.broadcast[0]?.author).toEqual(ADA);
		expect(textOf(await h.authority.content())).toBe("hello world\n");
	});

	it("REFUSES an edited room and leaves it exactly as it was", async () => {
		const h = await seeded("hello\n", canonicalAt(1));
		await h.authority.submit(
			submission({ change: edit("hello\n", "hello, unsaved\n") }),
			ADA,
		);
		const head = await h.authority.head();
		h.broadcast.length = 0;

		const result = await h.authority.adoptCanonical(
			offer(canonicalAt(2), "something else entirely\n"),
		);

		// The refusal is the product behaviour: a server that silently replaced a colleague's
		// unsaved work would be the same class of data loss the grounding stamp exists to prevent.
		expect(result).toMatchObject({ ok: false, code: "edited" });
		// The refusal still carries the stamp in force, so a refused caller learns what its
		// commits must be pinned to rather than falling back to the store's latest.
		expect(result.canonical).toEqual({ revision: 1, revisionId: "rev-1" });
		expect(await h.authority.head()).toEqual(head);
		expect(h.broadcast).toEqual([]);
		expect(textOf(await h.authority.content())).toBe("hello, unsaved\n");
	});

	it("replaces an edited room only when the user explicitly forced it", async () => {
		const h = await seeded("hello\n", canonicalAt(1));
		await h.authority.submit(
			submission({ change: edit("hello\n", "hello, unsaved\n") }),
			ADA,
		);

		const result = await h.authority.adoptCanonical(
			offer(canonicalAt(2), "replaced\n", true),
		);

		expect(result).toMatchObject({ ok: true, effect: "adopted" });
		expect(textOf(await h.authority.content())).toBe("replaced\n");
		// Still one ordinary row, so the peers watching this document see it converge rather than
		// being reset underneath them.
		expect(await h.authority.head()).toEqual({ generation: 0, revision: 2 });
		expect(h.broadcast.at(-1)?.revision).toBe(2);
	});

	it.each([canonicalAt(1), { revision: 2, revisionId: "different-id" }])(
		"does not force-restore an older or differently identified saved version %s",
		async (canonical) => {
			const h = await seeded("saved\n", canonicalAt(2));
			await h.authority.submit(
				submission({ change: edit("saved\n", "preserve my draft\n") }),
				ADA,
			);
			h.broadcast.length = 0;
			expect(
				await h.authority.adoptCanonical(
					offer(canonical, "replacement\n", true),
				),
			).toMatchObject({ ok: true, effect: "current" });
			expect(textOf(await h.authority.content())).toBe("preserve my draft\n");
			expect(h.broadcast).toEqual([]);
		},
	);

	it("re-checks the prefetch inside the span and retries rather than adopting onto stale content", () => {
		const h = harness();
		const state: OtStreamState = {
			generation: 0,
			revision: 4,
			rows: [],
			windowBase: 4,
			materialized: 4,
			liveChangeUnits: 0,
			canonical: { revision: 1, revisionId: "rev-1", atRevision: 4 },
			clients: new Map(),
		};

		// A stamp the stream has moved past: the difference below would be computed against content
		// the room no longer has, and the row appended at a position that is no longer head.
		expect(
			adoptCanonicalSynchronously(
				state,
				h.deps,
				offer(canonicalAt(2), "x"),
				prefetch({ revision: 3, baseRevision: 4, content: doc("stale") }),
			),
		).toBe("retry");
		// And the base the content was folded from, for the reason the accept span states.
		expect(
			adoptCanonicalSynchronously(
				state,
				h.deps,
				offer(canonicalAt(2), "x"),
				prefetch({ revision: 4, baseRevision: 3, content: doc("stale") }),
			),
		).toBe("retry");
		expect(h.values.get("ot:canonical")).toBeUndefined();
	});
});

// =======================================================================================

describe("OtAuthority.groundCanonical", () => {
	/** The stream position a commit was written from, and the text it wrote. */
	async function committedFrom(h: Harness): Promise<{
		at: { generation: number; revision: number };
		files: CodeContent;
	}> {
		const snapshot = await h.authority.snapshot();
		return { at: snapshot.position, files: snapshot.content };
	}

	it("grounds a room that kept typing through its own commit", async () => {
		const h = await seeded("hello\n", canonicalAt(5));
		// Ada types, and commits what the room holds at revision 1.
		await h.authority.submit(
			submission({ change: edit("hello\n", "hello world\n") }),
			ADA,
		);
		const commit = await committedFrom(h);
		// ...and keeps typing while the commit is in flight.
		await h.authority.submit(
			submission({
				revision: 1,
				seq: 2,
				change: edit("hello world\n", "hello world!\n"),
			}),
			ADA,
		);

		// Offered as an adoption, the room's own commit is refused: it is neither unedited nor
		// byte-identical any more. That refusal is what wedged the document -- the surface says the
		// shared source is "behind" a revision the room is ahead of, blocks Commit, and offers only
		// a replacement that discards everything typed since.
		expect(
			await h.authority.adoptCanonical(offer(canonicalAt(6), "hello world\n")),
		).toMatchObject({ ok: false, code: "edited" });

		// Grounded at the position it was committed from, it is accepted.
		const result = await h.authority.groundCanonical({
			canonical: canonicalAt(6),
			files: commit.files,
			at: commit.at,
		});

		expect(result).toEqual({
			ok: true,
			effect: "repaired",
			canonical: { revision: 6, revisionId: "rev-6" },
		});
		// Nothing was written to the document: no row, no broadcast, not a byte moved.
		expect(await h.authority.head()).toEqual({ generation: 0, revision: 2 });
		expect(textOf(await h.authority.content())).toBe("hello world!\n");
		// The room now pins its commits to 6, which is the revision its text descends from.
		expect(await h.authority.canonical()).toEqual({
			revision: 6,
			revisionId: "rev-6",
		});
	});

	it("still refuses a revision that landed OUT OF BAND after a grounding", async () => {
		const h = await seeded("hello\n", canonicalAt(5));
		await h.authority.submit(
			submission({ change: edit("hello\n", "hello world\n") }),
			ADA,
		);
		const commit = await committedFrom(h);
		await h.authority.submit(
			submission({
				revision: 1,
				seq: 2,
				change: edit("hello world\n", "hello world!\n"),
			}),
			ADA,
		);
		await h.authority.groundCanonical({
			canonical: canonicalAt(6),
			files: commit.files,
			at: commit.at,
		});

		// A proposal merge, a tedi tool edit or an API write produced revision 7 while this room
		// held revision 6's text plus unsaved edits. That is the case the whole record exists for,
		// and grounding must not have weakened it.
		const result = await h.authority.adoptCanonical(
			offer(canonicalAt(7), "somebody else's merge\n"),
		);

		expect(result).toMatchObject({ ok: false, code: "edited" });
		expect(result.canonical).toEqual({ revision: 6, revisionId: "rev-6" });
		expect(textOf(await h.authority.content())).toBe("hello world!\n");
	});
});

// =======================================================================================

describe("OtAuthority.snapshot", () => {
	it("never stamps post-adoption content with the pre-adoption grounding", async () => {
		const h = await seeded("hello\n", canonicalAt(5));
		// The base read the snapshot yields on is the exact window an adoption can land in. Assembled
		// from separate `head()`/`content()`/`canonical()` reads, the answer could carry the adopted
		// content under the old stamp -- or the old content at the new revision, which makes a
		// joining client apply a row it already has and throw out of its own fold.
		const hold = h.holdNextGet("ot:base");
		const reading = h.authority.snapshot();
		await hold.entered;
		// The adoption lands completely while the handshake's read is parked: a row is
		// appended, the head moves, and the grounding stamp moves with it.
		expect(
			await h.authority.adoptCanonical(offer(canonicalAt(6), "hello world\n")),
		).toMatchObject({ ok: true, effect: "adopted" });
		hold.release();
		const snapshot = await reading;

		// Whichever side of the adoption it fell on, it is one side of it. Content read after the
		// row under a position read before it is content at revision 1 stamped revision 0 -- and a
		// client handed that applies the adoption row a second time and throws out of its own fold.
		const stamped =
			snapshot.canonical.revision === 6
				? { revision: 1, text: "hello world\n" }
				: { revision: 0, text: "hello\n" };
		expect(snapshot.position.revision).toBe(stamped.revision);
		expect(textOf(snapshot.content)).toBe(stamped.text);
	});
});
