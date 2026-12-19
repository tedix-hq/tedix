// @vitest-environment node
// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { describe, expect, it } from "vite-plus/test";
import type { CollabVerifiedIdentity } from "../presence";
import {
	type CodeChange,
	type CodeContent,
	diffFiles,
	transformCodeChange,
} from "./code-change";
import { OtAuthority } from "./authority";
import type {
	OtAuthorityStorage,
	CodeChangeSubmitResult,
} from "./ot-authority-types";
import { CAPACITY_MESSAGE } from "./ot-submission";
import type { CodeChangeRow, CodeChangeSubmission } from "./wire";
import { OtClient } from "./client";
import type {
	OtBlockedState,
	OtClientDelegate,
	RemoteFileEvent,
} from "./client-delegate";

// Two harnesses, deliberately:
//
//  - `TestHarness` drives the client against a scripted delegate, which is the only way to open the
//    exact windows the failure ladder lives in (a response that never arrives, an echo that is lost,
//    a `capacity` refusal). Rows are fed by hand, exactly as a transport would.
//  - `serverHarness` drives one or more clients through a REAL `OtAuthority`, so convergence is
//    proven against the actual ordering point rather than against a re-implementation of it.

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

/** The change that turns `before` into `after` -- what an editor would hand `applyLocalChange`. */
function edit(before: string, after: string): CodeChange {
	return diffFiles(doc(before), doc(after));
}

function flush(ms = 5): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function row(
	generation: number,
	revision: number,
	change: CodeChange,
	submission?: { clientId: string; seq: number },
): CodeChangeRow {
	return {
		generation,
		revision,
		timestampMs: 1_700_000_000_000 + revision,
		author: submission ? ADA : GRACE,
		change,
		...(submission !== undefined ? { submission } : {}),
	};
}

const ACCEPTED = (revision: number): CodeChangeSubmitResult => ({
	ok: true,
	duplicate: false,
	generation: 0,
	revision,
});

// =======================================================================================

class TestHarness {
	base: { position: { generation: number; revision: number }; text: string } = {
		position: { generation: 0, revision: 0 },
		text: "abc",
	};
	baseFetches = 0;
	submissions: CodeChangeSubmission[] = [];
	submitResult: (
		submission: CodeChangeSubmission,
	) => Promise<CodeChangeSubmitResult> = async () => ACCEPTED(1);

	discards = 0;
	fatal: unknown = null;
	remoteEvents: RemoteFileEvent[][] = [];
	dirty: boolean[] = [];
	/** Every `hasLocalEdits()` TRANSITION the client pushed, in order. */
	unacknowledged: boolean[] = [];
	blocked: (OtBlockedState | null)[] = [];

	readonly delegate: OtClientDelegate = {
		fetchBase: async () => {
			this.baseFetches += 1;
			return { position: this.base.position, content: doc(this.base.text) };
		},
		submit: (submission) => {
			this.submissions.push(submission);
			return this.submitResult(submission);
		},
		isTransientError: (error) =>
			error instanceof Error && error.message === "transient",
		onRemoteChange: (events) => {
			this.remoteEvents.push(events);
		},
		onLocalEditsDiscarded: () => {
			this.discards += 1;
		},
		onDirtyState: (dirty) => {
			this.dirty.push(dirty);
		},
		onUnacknowledgedEdits: (unacknowledged) => {
			this.unacknowledged.push(unacknowledged);
		},
		onBlocked: (blocked) => {
			this.blocked.push(blocked);
		},
		onFatalError: (error) => {
			this.fatal = error;
		},
	};

	readonly client = new OtClient(this.delegate);

	async started(): Promise<this> {
		this.client.start();
		await flush();
		this.remoteEvents.length = 0;
		return this;
	}

	text(): string {
		return textOf(this.client.getContent());
	}
}

// =======================================================================================

interface ServerHarness {
	authority: OtAuthority;
	broadcasts: CodeChangeRow[];
	/** A client wired to the authority. `subscribed: false` simulates a lost echo stream. */
	attach(
		author: CollabVerifiedIdentity,
		options?: { subscribed?: boolean },
	): { client: OtClient; delegate: OtClientDelegate };
}

async function serverHarness(text: string): Promise<ServerHarness> {
	const values = new Map<string, unknown>();
	const sinks = new Set<(rows: readonly CodeChangeRow[]) => void>();
	const broadcasts: CodeChangeRow[] = [];
	let clock = 1_700_000_000_000;

	const storage: OtAuthorityStorage = {
		// Round-tripped through JSON, like the real DO storage and like `authority.test.ts`.
		get: async <T>(key: string) => {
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
			values.delete(key);
		},
	};

	const authority = new OtAuthority({
		storage,
		broadcast: (row) => {
			broadcasts.push(row);
			for (const sink of sinks) sink([row]);
		},
		now: () => (clock += 1),
	});
	// The stamp says WHICH canonical revision the seeded content is; these tests never move it,
	// so one grounding is enough for the whole harness.
	expect(
		await authority.seed(doc(text), { revision: 1, revisionId: "rev-1" }),
	).toEqual({ seeded: true });

	return {
		authority,
		broadcasts,
		attach: (author, options) => {
			const delegate: OtClientDelegate = {
				// ONE snapshot, exactly as the room's handshake takes it: position and content read in
				// the same synchronous continuation, so a client can never be handed content at one
				// revision stamped with another.
				fetchBase: async () => {
					const snapshot = await authority.snapshot();
					return {
						content: snapshot.content,
						position: snapshot.position,
					};
				},
				submit: (submission) => authority.submit(submission, author),
				isTransientError: (error) =>
					error instanceof Error && error.message === "transient",
				...(options?.subscribed === false
					? {}
					: {
							subscribe: (deliver) => {
								sinks.add(deliver);
								return () => sinks.delete(deliver);
							},
						}),
				onRemoteChange: () => {},
				onLocalEditsDiscarded: () => {},
				onDirtyState: () => {},
				onUnacknowledgedEdits: () => {},
				onBlocked: () => {},
				onFatalError: (error) => {
					throw error;
				},
			};
			return { client: new OtClient(delegate), delegate };
		},
	};
}

async function settle(clients: readonly OtClient[]): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		await flush(2);
		if (clients.every((client) => !client.hasLocalEdits())) return;
	}
	throw new Error("clients never settled");
}

// =======================================================================================

describe("OtClient: rebasing", () => {
	it("transforms in-flight and pending edits over a remote row", async () => {
		const h = await new TestHarness().started();
		h.submitResult = () => new Promise(() => {});

		h.client.applyLocalChange(edit("abc", "Xabc")); // in flight
		await flush();
		h.client.applyLocalChange(edit("Xabc", "XabcP")); // pending behind it
		expect(h.submissions).toHaveLength(1);
		const local = h.submissions[0]!;

		// A remote row the server ordered FIRST: append "Y" to "abc".
		const remote = edit("abc", "abcY");
		h.remoteEvents.length = 0;
		h.client.pushRow(row(0, 1, remote));
		await flush();

		// Display is the doubly-transformed row on top of everything local.
		expect(h.text()).toBe("XabcYP");
		expect(h.remoteEvents).toHaveLength(1);
		expect(h.remoteEvents[0]!.map((event) => event.path)).toEqual([PATH]);

		// The server transforms the in-flight change over the row exactly as we just did, so its echo
		// is a display no-op.
		const serverSide = transformCodeChange(remote, local.change).b;
		h.remoteEvents.length = 0;
		h.client.pushRow(
			row(0, 2, serverSide, { clientId: local.clientId, seq: local.seq }),
		);
		await flush();
		expect(h.remoteEvents).toEqual([]);
		expect(h.text()).toBe("XabcYP");
	});

	it("fills a missing echo only after the preceding row and then drains held rows", async () => {
		const h = await new TestHarness().started();
		h.submitResult = async () => ACCEPTED(2);

		h.client.applyLocalChange(edit("abc", "Xabc"));
		h.client.pushRow(row(0, 3, edit("XabcY", "XabcYZ")));
		await flush();

		expect(h.client.getPosition()).toEqual({ generation: 0, revision: 0 });
		expect(h.client.hasLocalEdits()).toBe(true);

		h.client.pushRow(row(0, 1, edit("abc", "abcY")));
		await settle([h.client]);

		expect(h.client.getPosition()).toEqual({ generation: 0, revision: 3 });
		expect(h.text()).toBe("XabcYZ");
		expect(h.remoteEvents).toHaveLength(2);
	});
});

describe("OtClient: the failure ladder", () => {
	it("retries a transient failure with a byte-identical payload, never re-based", async () => {
		const h = await new TestHarness().started();
		let attempts = 0;
		let resolveDone: () => void = () => {};
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		h.submitResult = async () => {
			attempts += 1;
			if (attempts === 1) throw new Error("transient");
			resolveDone();
			return ACCEPTED(2);
		};

		h.client.applyLocalChange(edit("abc", "abcd"));
		await flush();
		expect(attempts).toBe(1);
		expect(h.dirty).toContain(true);

		// A remote row lands during the backoff, rebasing the in-flight CHANGE. The retry's WIRE
		// must be unaffected: the authority's dedupe digest covers the claimed generation and
		// revision as well as the change, so a retry that renumbered or re-based itself would be
		// read as different content under a used seq and rejected.
		h.client.pushRow(row(0, 1, edit("abc", "Zabc")));
		await flush();
		expect(h.client.getPosition().revision).toBe(1);

		await done;
		await flush();
		expect(attempts).toBe(2);
		expect(h.submissions).toHaveLength(2);
		expect(h.submissions[1]).toEqual(h.submissions[0]);
		expect(h.submissions[1]!.seq).toBe(1);
		expect(h.submissions[1]!.revision).toBe(0);
	}, 10_000);

	it("surfaces `capacity` as a blocked state that holds the edits and clears on acceptance", async () => {
		const h = await new TestHarness().started();
		let attempts = 0;
		h.submitResult = async () => {
			attempts += 1;
			return attempts === 1
				? {
						ok: false,
						code: "capacity",
						message: CAPACITY_MESSAGE,
					}
				: ACCEPTED(1);
		};

		h.client.applyLocalChange(edit("abc", "abcd"));
		await flush();
		// Not a silent stall: the state reaches the surface, and nothing is discarded. The message
		// does NOT tell the user to commit -- see `CAPACITY_MESSAGE`.
		expect(h.client.getBlocked()).toEqual({
			code: "capacity",
			message: CAPACITY_MESSAGE,
		});
		// `.at(-1)`, not `[0]`: the rebuild tail republishes all three recovery signals
		// unconditionally, so a started client has already pushed one `null`. Asserting a
		// fixed index here would break the moment another unconditional republish is added,
		// which is exactly the kind of edit that must stay easy to make.
		expect(h.blocked.at(-1)?.code).toBe("capacity");
		expect(h.discards).toBe(0);
		expect(h.client.hasLocalEdits()).toBe(true);

		// The window is reclaimed again; the identical retry is accepted and the block lifts.
		await flush(1500);
		expect(attempts).toBe(2);
		expect(h.client.getBlocked()).toBeNull();
		expect(h.blocked.at(-1)).toBeNull();
	}, 10_000);
});

describe("OtClient against a real OtAuthority", () => {
	it("converges two clients editing concurrently", async () => {
		const server = await serverHarness("hello\n");
		const a = server.attach(ADA).client;
		const b = server.attach(GRACE).client;
		a.start();
		b.start();
		await flush();

		// Round one: concurrent edits at different ends of the line, submitted before either has seen
		// the other's.
		a.applyLocalChange(edit("hello\n", "hello world\n"));
		b.applyLocalChange(edit("hello\n", "HELLO\n"));
		await settle([a, b]);

		const converged = textOf(a.getContent());
		expect(textOf(b.getContent())).toBe(converged);
		expect(textOf(await server.authority.content())).toBe(converged);

		// Round two: each client edits its own (now identical) display, again concurrently.
		a.applyLocalChange(edit(converged, `${converged}A`));
		b.applyLocalChange(edit(converged, `B${converged}`));
		await settle([a, b]);

		const final = textOf(a.getContent());
		expect(textOf(b.getContent())).toBe(final);
		expect(textOf(await server.authority.content())).toBe(final);
		expect(final).toContain("world");
		expect(final.startsWith("B")).toBe(true);
		expect(final.endsWith("A\n") || final.endsWith("A")).toBe(true);
		expect((await server.authority.head()).revision).toBe(4);
	});

	it("dedupes a retried submission on the server and lands it exactly once", async () => {
		const server = await serverHarness("abc");
		// No subscription: the echo row never reaches this client, which is the case the retry has to
		// survive -- the first attempt was in fact accepted and only its response was lost.
		const { client, delegate } = server.attach(ADA, { subscribed: false });
		const sent: CodeChangeSubmission[] = [];
		let attempts = 0;
		const realSubmit = delegate.submit.bind(delegate);
		delegate.submit = async (submission) => {
			sent.push(submission);
			attempts += 1;
			const result = await realSubmit(submission);
			if (attempts === 1) throw new Error("transient");
			return result;
		};

		client.start();
		await flush();
		client.applyLocalChange(edit("abc", "abcd"));
		await flush(1500);

		expect(attempts).toBe(2);
		// Byte-identical resend, which is what lets the digest recognize it.
		expect(sent[1]).toEqual(sent[0]);
		// Accepted ONCE: the second attempt was recognized as the same submission, not applied again.
		expect((await server.authority.head()).revision).toBe(1);
		expect(server.broadcasts).toHaveLength(1);
		expect(textOf(await server.authority.content())).toBe("abcd");
		// And the lost-echo backstop folded our own change in at the position the ack named.
		expect(client.hasLocalEdits()).toBe(false);
		expect(client.getPosition()).toEqual({ generation: 0, revision: 1 });
		expect(textOf(client.getContent())).toBe("abcd");
	}, 10_000);

	it("converges a client that reconnects and replays the rows it missed", async () => {
		const server = await serverHarness("abc");
		const a = server.attach(ADA).client;
		a.start();
		await flush();

		// A second, disconnected participant submits straight to the authority.
		expect(
			await server.authority.submit(
				{
					generation: 0,
					revision: 0,
					clientId: "offline-peer",
					seq: 1,
					change: edit("abc", "abcZ"),
				},
				GRACE,
			),
		).toMatchObject({ ok: true, revision: 1 });
		await flush();
		expect(textOf(a.getContent())).toBe("abcZ");

		// The reconnect replay hands back everything from position 0 -- including the row already
		// applied. `selectUnappliedRows` drops it; nothing is applied twice.
		const replay = await server.authority.rowsSince({
			generation: 0,
			revision: 0,
		});
		expect(replay).not.toBeNull();
		a.pushRows(replay!);
		await flush();
		expect(textOf(a.getContent())).toBe("abcZ");
		expect(a.getPosition().revision).toBe(1);
	});
});

// =======================================================================================
