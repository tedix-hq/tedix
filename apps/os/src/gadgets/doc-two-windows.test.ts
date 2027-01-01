import { blocksFromRichText as storedBlocks } from "@tedix/api-contract/utils/os-document";
import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import { WORKSPACE_ROOM_OUTPUT_REVISION_PATH } from "@tedix/api-contract/utils/workspace-room";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { CollabRoomState, CollabSocket } from "@/collab/collab-access";
import {
	type CollabClientFrame,
	type CollabServerFrame,
	encodeFrame,
	parseServerFrame,
} from "@/collab/protocol";
import { CollabRoom } from "@/collab/room";
import { editableCopyContent } from "@tedix/document-model/office-file-copy";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { withoutThoseOf } from "@tedix/document-model/suggestion-marks";
import {
	decideSuggestions,
	suggestionsIn,
} from "@tedix/document-model/suggestions";
import { documentSchema } from "@tedix/document-model/schema";
import { mountDocClient } from "./doc-client";
import type { DocClientBridge } from "./doc-client-types";

type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
const workspaceId = "11111111-1111-4111-8111-111111111111";
const outputId = "22222222-2222-4222-8222-222222222222";
const output = { id: outputId, title: "Plan", workspaceId, kind: "document" };
const projections = { documentBlocks: storedBlocks };
const revisionId = (revision: number) =>
	`00000000-0000-4000-8000-${String(revision).padStart(12, "0")}`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = (content: DocumentContent) =>
	content.richText!.content.map((node) =>
		(node.content ?? []).map((part) => part.text).join(""),
	);

/** A saved document with its suggestions. */
const parsed = ({ suggested, richText }: DocumentContent) =>
	documentSchema().nodeFromJSON(suggested ?? richText!);

const cleanups: (() => void)[] = [];
afterAll(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** One stored file and its live room, with the delays a network adds. */
function workspace(second = "Intro", initial?: OsOutputContent) {
	const paragraph = (text: string) => ({
		type: "paragraph",
		...(text ? { content: [{ type: "text", text }] } : {}),
	});
	const richText = {
		type: "doc" as const,
		content: [paragraph("Heading"), paragraph(second)],
	};
	const revisions: DocumentContent[] = [
		(initial ?? {
			kind: "document",
			richText,
			blocks: storedBlocks(richText as never),
		}) as DocumentContent,
	];
	const read = (revision: number) => structuredClone(revisions[revision - 1]!);
	const newRoom = () => {
		const sockets: CollabSocket[] = [];
		const values = new Map<string, unknown>();
		const room = new CollabRoom(
			{
				storage: {
					get: async <T>(key: string) => values.get(key) as T | undefined,
					list: async <T>({ prefix }: { prefix: string }) =>
						new Map(
							[...values].filter(([key]) => key.startsWith(prefix)),
						) as Map<string, T>,
					put: async (key, value) =>
						void values.set(key, structuredClone(value)),
					delete: async (key) => void values.delete(key),
				},
				acceptWebSocket: () => {},
				getWebSockets: () => sockets,
			} satisfies CollabRoomState,
			{
				API_SERVICE: {
					fetch: async () => Response.json({ roles: { member: "build" } }),
				},
			} as never,
		);
		return { room, sockets };
	};
	let own = newRoom();
	const moves = new Set<() => void>();
	const lag = { up: 5, down: 5, commit: 10, notice: 10 };

	async function notify(revision: number, liveSeq?: number) {
		await wait(lag.notice);
		for (const tell of apart) tell(revision);
		await own.room.fetch(
			new Request(
				`https://room.internal${WORKSPACE_ROOM_OUTPUT_REVISION_PATH}`,
				{
					method: "POST",
					body: JSON.stringify({
						outputId,
						revisionId: revisionId(revision),
						revision,
						...(liveSeq === undefined ? {} : { liveSeq }),
					}),
				},
			),
		);
	}
	/** Save as `saveOsOutputPatch` does. */
	async function patch(input: {
		baseRevision: number;
		patch: OutputPatch;
		liveSeq?: number;
		suggesting?: boolean;
	}) {
		await wait(lag.commit);
		const current = revisions.length;
		if (input.liveSeq !== undefined && input.baseRevision !== current)
			throw Object.assign(new Error("A newer revision has been saved"), {
				code: "revision_conflict",
			});
		const base = read(input.baseRevision);
		const mine = applyOutputPatch(base, input.patch, projections);
		let next: OsOutputContent = mine;
		if (input.baseRevision < current) {
			const merged = mergeOutputContent(base, mine, read(current), projections);
			if (!merged.ok)
				throw Object.assign(new Error("Both changed it"), {
					code: "revision_conflict",
				});
			next = merged.content;
		}
		if (input.suggesting) {
			// The API saves nothing else for someone who may only comment.
			const { suggested: _before, ...text } = read(current);
			const { suggested: _after, ...now } = next as DocumentContent;
			const others = (content: unknown) =>
				withoutThoseOf(parsed(content as DocumentContent), "cy").toJSON();
			try {
				expect(now).toEqual(text);
				expect(others(next)).toEqual(others(read(current)));
			} catch (error) {
				refusals.push(error);
				throw Object.assign(new Error("refused"), { code: "not_permitted" });
			}
		}
		revisions.push(next as DocumentContent);
		const revision = revisions.length;
		await notify(revision, input.liveSeq);
		return {
			output,
			revision: { id: revisionId(revision), revision },
			mergedWith: null,
			catchUp: diffOutputContent(mine, next),
		};
	}

	const refusals: unknown[] = [];
	const apart = new Set<(revision: number) => void>();
	/**
	 * `kept` is what an earlier window left; `early` opens before the room is
	 * up. `place` is another room than the workspace's: that one hears of saves
	 * only through the notice that a file changed.
	 */
	async function open(
		name: string,
		kept: unknown = null,
		early = false,
		place?: ReturnType<typeof newRoom>,
		/** They may only comment. */
		only = false,
	) {
		let { room, sockets } = place ?? own;
		const slot = `${name} ${crypto.randomUUID()}`;
		let draft = kept;
		let roomDown = early;
		const pending = new Map<number, (frame: CollabServerFrame) => void>();
		const rejects: (() => void)[] = [];
		let nextId = 1;
		const post = (method: string, params: unknown) =>
			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: { jsonrpc: "2.0", method, params },
				}),
			);
		let attachment: unknown = {
			peerId: sockets.length + 1,
			identity: {
				displayName: slot,
				key: name,
				kind: "human",
				role: "member",
				verified: true,
			},
			access: { workspaceId, userId: "member", role: "build" },
		};
		const deliveries = new Set<ReturnType<typeof setTimeout>>();
		let closed = false;
		let offline = false;
		const socket: CollabSocket = {
			send(data) {
				const frame = parseServerFrame(data as string);
				if (closed || offline || !frame) return;
				const timer = setTimeout(() => {
					deliveries.delete(timer);
					if ("id" in frame && typeof frame.id === "number")
						return pending.get(frame.id)?.(frame);
					if (frame.t === "output")
						post("tedix/outputs-changed", {
							outputs: [{ slot, outputId, revision: frame.revision }],
						});
					else if (frame.t.startsWith("live."))
						post("tedix/output-live", { ...frame, slot });
				}, lag.down);
				deliveries.add(timer);
			},
			close() {
				if (closed) return;
				closed = true;
				sockets.splice(sockets.indexOf(socket), 1);
				for (const timer of deliveries) clearTimeout(timer);
				deliveries.clear();
				pending.clear();
			},
			serializeAttachment: (value) => void (attachment = value),
			deserializeAttachment: () => attachment,
		};
		sockets.push(socket);
		const tell = (revision: number) =>
			!closed &&
			post("tedix/outputs-changed", {
				outputs: [{ slot, outputId, revision }],
			});
		if (place) apart.add(tell);
		moves.add(() => {
			post("tedix/output-live", { t: "live.connection", connected: false });
			for (const reject of rejects.splice(0)) reject();
			({ room, sockets } = own);
			sockets.push(socket);
			attachment = { ...(attachment as object), live: [] };
			post("tedix/output-live", { t: "live.connection", connected: true });
		});
		/** Extra delay on this window alone, as a stalled one has. */
		const stall = { up: 0, read: 0, stamp: 0, reply: Promise.resolve() };
		/** The next `reads` reads of the file fail, as a server that is struggling does. */
		const flaky = { reads: 0 };
		let confirmed = 0;
		let sending: Promise<unknown> = Promise.resolve();
		const send = (frame: CollabClientFrame) =>
			(sending = sending
				.then(() =>
					wait(
						lag.up + stall.up + (frame.t === "live.stamp" ? stall.stamp : 0),
					),
				)
				.then(() => {
					if (!closed && !offline)
						return room.webSocketMessage(socket, encodeFrame(frame));
				}));
		const bridge = {
			call: async (method: string, args?: unknown) => {
				const input = args as Record<string, unknown>;
				if (method === "context")
					return {
						workspaceId,
						role: only ? "use" : "owner",
						gadget: { revision: 3 },
						settings: { slot },
						grants: [
							{
								slot,
								operations: ["outputs.read", "outputs.write", "outputs.patch"],
							},
						],
					};
				if (method === "doc.comments") {
					if (only && input.action === "ready")
						post("tedix/comments", {
							threads: [],
							canComment: true,
							you: { by: name, name },
						});
					return null;
				}
				if (method === "app.draft.read") return draft;
				if (method === "app.draft.write")
					return void (draft = structuredClone(input));
				if (method === "app.draft.clear") return void (draft = null);
				if (offline) throw new Error("offline");
				if (
					flaky.reads > 0 &&
					(method === "outputs.changes" || method === "outputs.readRevision")
				) {
					flaky.reads--;
					throw Object.assign(new Error("Service Unavailable"), {
						code: "SERVICE_UNAVAILABLE",
					});
				}
				if (method === "outputs.patch") {
					const result = await patch(input as never);
					await stall.reply;
					return result;
				}
				if (method === "outputs.live") {
					if (roomDown) throw new Error("no room");
					const { action, slot: _slot, ...rest } = input;
					const id = nextId++;
					const frame = {
						t: `live.${action}`,
						id,
						outputId,
						...rest,
					};
					if (action === "stamp" || action === "leave")
						return void send(frame as never);
					const answer = new Promise<CollabServerFrame>((resolve, reject) => {
						pending.set(id, resolve);
						rejects.push(() => reject(new Error("offline")));
					});
					void send(frame as never);
					const reply = await answer;
					if (reply.t === "live.state") return reply.view;
					if (reply.t === "live.result") {
						if (action === "steps" && reply.ok) confirmed = reply.version;
						return { ok: reply.ok, version: reply.version };
					}
					throw new Error("refused");
				}
				await wait(lag.commit + stall.read);
				if (offline) throw new Error("offline");
				const current = revisions.length;
				if (method === "outputs.changes")
					return {
						output,
						revision: {
							id: revisionId(current),
							revision: current,
							createdByKind: "user",
						},
						patch: diffOutputContent(
							read(input.sinceRevision as number),
							read(current),
						),
					};
				if (method === "outputs.readRevision") {
					const revision = Number(input.revision ?? current);
					return {
						output,
						revision: {
							id: revisionId(revision),
							revision,
							content: read(revision),
						},
					};
				}
				throw new Error(`Unexpected bridge call: ${method}`);
			},
		} as DocClientBridge;
		const root = document.createElement("div");
		document.body.append(root);
		const mounted = await mountDocClient(root, bridge);
		const close = () => {
			if (closed) return;
			mounted.destroy();
			socket.close();
			root.remove();
		};
		cleanups.push(close);
		const editor = mounted.editor!;
		return {
			mounted,
			editor,
			root,
			stall,
			flaky,
			get confirmed() {
				return confirmed;
			},
			close,
			get draft() {
				return draft;
			},
			/** Take the room away and bring it back; the file can still be saved. */
			room(on: boolean) {
				roomDown = !on;
				post("tedix/output-live", { t: "live.connection", connected: on });
			},
			/** Cut this window off, and back on. */
			offline(on: boolean) {
				offline = on;
				if (on) for (const reject of rejects.splice(0)) reject();
			},
			get status() {
				return root.querySelector(".editor-save-status")?.textContent;
			},
			/** Type at the caret, letter by letter. */
			async type(text: string, pause: number) {
				for (const letter of text) {
					editor.view.dispatch(editor.state.tr.insertText(letter));
					await wait(pause);
				}
			},
			get lines() {
				return lines({ richText: editor.getJSON() } as never);
			},
			/** Type a new last line a few letters at a time. */
			async typeLine(text: string, pause: number) {
				editor.commands.insertContentAt(editor.state.doc.content.size, {
					type: "paragraph",
				});
				editor.commands.setTextSelection(editor.state.doc.content.size - 1);
				for (const part of text.match(/.{1,3}/g)!) {
					editor.commands.insertContent(part);
					await wait(pause);
				}
			},
		};
	}
	/** An agent adds a line at the end, without the room. */
	async function agent(text: string) {
		for (;;) {
			const base = revisions.length;
			const from = read(base);
			const richText = {
				...from.richText!,
				content: [...from.richText!.content, paragraph(text)],
			};
			await wait(5);
			if (revisions.length !== base) continue;
			revisions.push({
				...from,
				richText,
				blocks: storedBlocks(richText as never),
			} as DocumentContent);
			await notify(revisions.length);
			return;
		}
	}
	/** Every window comes back to a room that holds no copy yet. */
	function restart() {
		own = newRoom();
		for (const move of moves) move();
	}
	return {
		lag,
		agent,
		open,
		newRoom,
		restart,
		refusals,
		stored: () => lines(revisions.at(-1)!),
		last: () => revisions.at(-1)!,
	};
}

async function until(done: () => boolean, ms = 10_000) {
	const end = Date.now() + ms;
	while (!done()) {
		if (Date.now() > end) return;
		await wait(5);
	}
}

it("accepts live edits in two windows on an imported Word document", async () => {
	const picture = {
		src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
		width: 1,
		height: 1,
	};
	const file = workspace(
		"Page two",
		editableCopyContent({
			kind: "document",
			format: "docx",
			truncated: false,
			blocks: [
				{
					type: "paragraph",
					text: "Page one",
					parts: [
						{
							type: "text",
							text: "Page one",
							marks: ["bold", "italic", "underline", "strike"],
						},
						{ type: "picture", picture },
						{ type: "pageBreak" },
					],
				},
				{
					type: "paragraph",
					text: "Pilot window",
					parts: [
						{ type: "text", text: "Pilot window" },
						{ type: "footnote", text: "Only at high water." },
					],
				},
			],
		}),
	);
	const a = await file.open("left");
	const b = await file.open("right");
	try {
		for (const tab of [a, b]) {
			for (const tag of ["strong", "em", "u", "s"])
				expect(tab.root.querySelector(tag)?.textContent).toBe("Page one");
			expect(
				tab.root
					.querySelector("p img[data-doc-inline-image]")
					?.getAttribute("src"),
			).toBe(picture.src);
			expect(tab.root.querySelector("[data-doc-page-break]")).not.toBeNull();
		}
		a.editor.commands.setTextSelection(a.editor.state.doc.content.size - 2);
		await a.type(" edited", 5);
		await until(
			() =>
				file.stored().at(-1) === "Pilot window edited" &&
				b.lines.at(-1) === "Pilot window edited",
		);
		expect(file.stored().at(-1)).toBe("Pilot window edited");
		expect(b.root.querySelector("p:last-child")?.textContent).toBe(
			"Pilot window edited [Footnote: Only at high water.]",
		);
		expect(b.editor.getJSON()).toEqual(a.editor.getJSON());
	} finally {
		a.close();
		b.close();
	}
}, 15_000);

/**
 * Two windows type three lines each. The second starts a line as soon as it
 * shows the first letters of the other's, while that one is still being typed
 * and saved. Delays differ from file to file but not from run to run.
 */
async function typeTogether(
	round: number,
	agent: boolean,
	onTestFinished: (close: () => void) => void,
) {
	let seed = round * 7919 + 1;
	const some = (n: number) => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return (seed >> 8) % n;
	};
	const file = workspace();
	const a = await file.open(`left ${round}`);
	onTestFinished(a.close);
	const b = await file.open(`right ${round}`);
	onTestFinished(b.close);
	await wait(60);
	Object.assign(file.lag, {
		up: 2 + some(30),
		down: 2 + some(30),
		commit: 5 + some(250),
		notice: 5 + some(80),
	});
	const typed = ["Heading", "Intro"];
	for (let step = 0; step < 3; step++) {
		const [first, second, third] = ["alpha", "bravo", "agent"].map(
			(who) => `${who} ${step} line`,
		) as [string, string, string];
		typed.push(first, second, ...(agent ? [third] : []));
		const others = [
			a.typeLine(first, 5 + some(80)),
			agent && wait(some(400)).then(() => file.agent(third)),
		];
		const seen = first.slice(0, 3 + some(10));
		await until(() => b.lines.some((line) => line.startsWith(seen)));
		await b.typeLine(second, 5 + some(60));
		await Promise.all(others);
	}
	const copies = () =>
		[a.lines, b.lines, file.stored()].map((copy) => copy.sort());
	typed.sort();
	await until(() =>
		copies().every((copy) => JSON.stringify(copy) === JSON.stringify(typed)),
	);
	// Doubled lines can also arrive with a late save.
	await wait(400);
	expect(copies()).toEqual([typed, typed, typed]);
}

describe.concurrent("two windows typing in one document", () => {
	const sentences = ["Alpha river in September", "Bravo garden in December"];
	const both = [sentences.join(""), sentences.toReversed().join("")];

	it.each([
		["at the end of a line", "Intro", false],
		["in an empty line", "", false],
		["while one of them is offline", "Intro", true],
	])(
		"keeps two sentences whole that are typed at one caret %s",
		async (_, line, offline) => {
			const file = workspace(line);
			const a = await file.open(`left ${line} ${offline}`);
			const b = await file.open(`right ${line} ${offline}`);
			await wait(60);
			Object.assign(file.lag, { up: 30, down: 40, commit: 80, notice: 20 });
			for (const tab of [a, b])
				tab.editor.commands.setTextSelection(
					tab.editor.state.doc.content.size - 1,
				);
			b.offline(offline);
			await Promise.all([
				a.type(sentences[0]!, 25),
				wait(10).then(() => b.type(sentences[1]!, 27)),
			]);
			if (offline) {
				await wait(500);
				expect(b.status).not.toBe("Saved");
				b.offline(false);
			}
			const copies = () => [a.lines[1], b.lines[1], file.stored()[1]];
			await until(() =>
				copies().every(
					(copy) => copy?.length === both[0]!.length + line.length,
				),
			);
			await until(() => a.status === "Saved" && b.status === "Saved");
			const [shown] = copies();
			expect(both.map((text) => line + text)).toContain(shown);
			expect(copies()).toEqual([shown, shown, shown]);
			a.close();
			b.close();
			const reopened = await file.open("reopened");
			await wait(300);
			expect(reopened.lines[1]).toBe(shown);
		},
		30_000,
	);

	it("keeps both sentences when one window could not join the others", async () => {
		const file = workspace();
		const a = await file.open("left");
		await wait(60);
		const b = await file.open("right");
		b.offline(true);
		Object.assign(file.lag, { up: 30, down: 40, commit: 80, notice: 20 });
		for (const tab of [a, b])
			tab.editor.commands.setTextSelection(
				tab.editor.state.doc.content.size - 1,
			);
		await Promise.all([a.type(sentences[0]!, 10), b.type(sentences[1]!, 11)]);
		b.offline(false);
		const copies = () => [a.lines[1], b.lines[1], file.stored()[1]];
		await until(
			() =>
				a.status === "Saved" &&
				b.status === "Saved" &&
				copies().every((copy) => copy?.length === both[0]!.length + 5),
		);
		const [shown] = copies();
		expect(both.map((text) => `Intro${text}`)).toContain(shown);
		expect(copies()).toEqual([shown, shown, shown]);
	}, 30_000);

	it("says Saved only once the file has the text", async () => {
		const file = workspace();
		const a = await file.open("left");
		await wait(60);
		file.lag.commit = 400;
		await a.typeLine("alpha line", 5);
		let early = false;
		await until(() => {
			early ||= a.status === "Saved" && !file.stored().includes("alpha line");
			return a.status === "Saved";
		});
		expect(early).toBe(false);
		expect(file.stored()).toContain("alpha line");
	}, 30_000);

	// Give the runner a case per pair so its concurrency limit covers these editors.
	it.for(
		[false, true].flatMap((agent) =>
			Array.from({ length: 10 }, (_, round) => ({
				round,
				agent,
				writer: agent ? "with an agent save" : "with two writers",
			})),
		),
	)(
		"keeps every overlapping line once in both windows and in the file ($writer, round $round)",
		{ timeout: 30_000 },
		({ round, agent }, { onTestFinished }) =>
			typeTogether(round, agent, onTestFinished),
	);

	it("shows the other window's line to someone who has typed since the file opened", async () => {
		const file = workspace();
		const b = await file.open("right");
		await wait(60);
		// Saves are slow, so only the room can deliver the other line in time.
		Object.assign(file.lag, { up: 40, down: 40, commit: 3_000 });
		const a = await file.open("left");
		// Typing starts before the room has answered, as a keen person's does.
		let typed = false;
		const typing = a
			.typeLine("alpha ".repeat(60).trim(), 20)
			.then(() => (typed = true));
		await wait(150);
		await b.typeLine("bravo line", 5);
		await until(() => typed || a.lines.includes("bravo line"));
		expect({ shown: a.lines.includes("bravo line"), typed }).toEqual({
			shown: true,
			typed: false,
		});
		await typing;
	}, 30_000);

	it("keeps a line typed while the window is still joining", async () => {
		const file = workspace();
		Object.assign(file.lag, { up: 100, down: 100 });
		const a = await file.open("left");
		await a.typeLine("alpha line", 5);
		await until(() => file.stored().includes("alpha line"));
		expect([a.lines, file.stored()]).toEqual([
			["Heading", "Intro", "alpha line"],
			["Heading", "Intro", "alpha line"],
		]);
	}, 30_000);

	it("holds an agent's line once when a stalled window and another both bring it in", async () => {
		const file = workspace();
		const a = await file.open("left");
		const b = await file.open("right");
		await wait(300);
		// The first window is asked to bring the save in, and is slow to send it.
		a.stall.up = 3_000;
		await file.agent("agent line");
		const expected = ["Heading", "Intro", "agent line"];
		// The agent saved the file itself: wait for both windows, then long
		// enough for the stalled one's late report to show a doubled line.
		await until(() => [a, b].every((tab) => tab.lines.includes("agent line")));
		await wait(4_000);
		expect([a.lines, b.lines, file.stored()]).toEqual([
			expected,
			expected,
			expected,
		]);
	}, 30_000);

	it("shows a line once when the other window brought it in but has not said so yet", async () => {
		const file = workspace();
		const a = await file.open("left");
		const b = await file.open("right");
		await wait(300);
		// The first window reads late; the second brings the save in meanwhile.
		a.stall.read = 3_000;
		b.stall.stamp = 10_000;
		await file.agent("first agent line");
		await until(() => a.lines.includes("first agent line"));
		await file.agent("second agent line");
		const expected = [
			"Heading",
			"Intro",
			"first agent line",
			"second agent line",
		];
		await until(() =>
			[a, b].every((tab) => tab.lines.includes("second agent line")),
		);
		await wait(3_000);
		expect([a.lines, b.lines, file.stored()]).toEqual([
			expected,
			expected,
			expected,
		]);
	}, 30_000);

	it("shows a line once when the other window's copy arrives before this one has sent its own", async () => {
		const file = workspace();
		const a = await file.open("left");
		const b = await file.open("right");
		await wait(300);
		// The second window brings the save in while its own typing is in flight.
		a.stall.read = 2_500;
		b.stall.up = 4_000;
		await b.typeLine("typed", 5);
		await file.agent("agent line");
		const expected = ["Heading", "Intro", "agent line", "typed"];
		const all = () => [a.lines, b.lines, file.stored()].map((l) => l.sort());
		await until(
			() =>
				[a, b].every(
					(tab) =>
						tab.lines.includes("agent line") && tab.lines.includes("typed"),
				) && file.stored().includes("typed"),
		);
		await wait(6_000);
		expected.sort();
		expect(all()).toEqual([expected, expected, expected]);
	}, 30_000);
});

// One after another: word of a connection reaches every window here.
describe("a window without its room", () => {
	it("adds words once when a window closed offline is opened before the room is up", async () => {
		const file = workspace();
		const a = await file.open("left");
		await wait(60);
		a.editor.commands.setTextSelection(a.editor.state.doc.content.size - 1);
		await a.type(" one two three", 15);
		a.offline(true);
		await a.type(" four five", 15);
		await wait(600);
		const left = a.draft;
		a.close();
		const b = await file.open("again", left, true);
		await wait(300);
		b.room(true);
		const text = "Intro one two three four five";
		await until(() => file.stored()[1] === text && b.status === "Saved");
		expect([b.lines[1], file.stored()[1]]).toEqual([text, text]);
	}, 30_000);

	it("adds words once when they were typed while joining and the page went right after", async () => {
		const file = workspace();
		Object.assign(file.lag, { up: 250, down: 250, commit: 250 });
		const a = await file.open("left");
		a.editor.commands.setTextSelection(a.editor.state.doc.content.size - 1);
		await a.type(" one two three", 5);
		// Joined, and the words are in the room; the file does not have them yet.
		await wait(900);
		const left = structuredClone(a.draft);
		a.offline(true);
		a.close();
		const b = await file.open("again", left);
		const text = "Intro one two three";
		await until(() => file.stored()[1] !== "Intro" && b.status === "Saved");
		expect([b.lines[1], file.stored()[1]]).toEqual([text, text]);
	}, 30_000);

	it("adds words once when the answer to a save without a room was lost", async () => {
		const file = workspace();
		const a = await file.open("left", null, true);
		a.editor.commands.setTextSelection(a.editor.state.doc.content.size - 1);
		file.lag.notice = 1_000;
		await a.type(" one two", 5);
		await until(() => file.stored()[1] === "Intro one two");
		await a.type(" three", 5);
		await wait(600);
		const left = a.draft;
		a.close();
		const b = await file.open("again", left, true);
		const text = "Intro one two three";
		await until(() => file.stored()[1] === text);
		expect([b.lines[1], file.stored()[1]]).toEqual([text, text]);
	}, 30_000);

	it("shows everyone the words saved while this window had no room", async () => {
		const file = workspace();
		const a = await file.open("left");
		await wait(60);
		a.editor.commands.setTextSelection(a.editor.state.doc.content.size - 1);
		await a.type(" one two three", 15);
		a.room(false);
		await a.type(" four five", 15);
		const text = "Intro one two three four five";
		await until(() => file.stored()[1] === text, 15_000);
		a.close();
		const b = await file.open("right");
		await until(() => b.lines[1] === text);
		await b.typeLine("bravo", 5);
		await until(() => file.stored().includes("bravo"));
		expect([b.lines, file.stored()]).toEqual([
			["Heading", text, "bravo"],
			["Heading", text, "bravo"],
		]);
	}, 40_000);

	it("restores only edits after an unanswered save from the old room", async () => {
		const file = workspace();
		const a = await file.open("old page", null, false, file.newRoom());
		const b = await file.open("new page");
		let release!: () => void;
		a.stall.reply = new Promise<void>((resolve) => {
			release = resolve;
		});
		await a.typeLine("alpha one", 5);
		await until(
			() =>
				file.stored().includes("alpha one") && b.lines.includes("alpha one"),
		);
		const saved = a.confirmed;
		a.editor.commands.insertContentAt(1, "Old ");
		await until(() => a.confirmed > saved);
		await b.typeLine("bravo one", 5);
		await b.typeLine("again", 5);
		await until(() => file.stored().includes("again"));
		await a.typeLine("again", 5);
		await until(() => JSON.stringify(a.draft).includes("again"));
		const left = a.draft;
		a.close();
		release();
		const c = await file.open("reloaded", left);
		await until(
			() =>
				file.stored().includes("Old Heading") &&
				b.status === "Saved" &&
				c.status === "Saved",
		);
		const expected = [
			"Old Heading",
			"Intro",
			"alpha one",
			"bravo one",
			"again",
			"again",
		].sort();
		expect(
			[b.lines, c.lines, file.stored()].map((copy) => copy.sort()),
		).toEqual([expected, expected, expected]);
	});

	it.each([1, 2, 3, 4])(
		"keeps both people's words when one is still in another room and then moves over (%i)",
		async (round) => {
			const file = workspace();
			const a = await file.open("old page", null, false, file.newRoom());
			const b = await file.open("new page");
			await wait(60);
			Object.assign(file.lag, {
				up: 10 * round,
				down: 15 * round,
				commit: 40 * round,
				notice: 20 * round,
			});
			await Promise.all([
				a.typeLine("alpha one", 40),
				b.typeLine("bravo one", 55),
			]);
			a.editor.commands.insertContentAt(1, "Old ");
			await Promise.all([
				a.typeLine("alpha two", 45),
				b.typeLine("bravo two", 35),
			]);
			// The old page closes, at another point of saving in every round.
			await until(() => JSON.stringify(a.draft).includes("alpha two"));
			await wait(150 * (round - 1));
			const left = a.draft;
			a.close();
			const c = await file.open("reloaded", left);
			await b.typeLine("bravo three", 20);
			const typed = [
				"Old Heading",
				"Intro",
				"alpha one",
				"alpha two",
				"bravo one",
				"bravo two",
				"bravo three",
			].sort();
			const copies = () =>
				[b.lines, c.lines, file.stored()].map((copy) => copy.sort());
			await until(() =>
				copies().every((copy) => String(copy) === String(typed)),
			);
			await wait(600);
			expect(copies()).toEqual([typed, typed, typed]);
		},
		30_000,
	);

	it("saves a short change made after the room starts a new copy", async () => {
		const file = workspace();
		const a = await file.open("left");
		const b = await file.open("right");
		await a.typeLine("a long line, saved in many steps", 20);
		await until(() => a.status !== "Saving…" && file.stored().length === 3);
		file.restart();
		await wait(100);
		await a.type("!", 5);
		const typed = ["Heading", "Intro", "a long line, saved in many steps!"];
		const now = () => [a.lines, b.lines, file.stored(), a.status, b.status];
		const settled = [typed, typed, typed, "Saved", "Saved"];
		await until(() => JSON.stringify(now()) === JSON.stringify(settled));
		await wait(300);
		expect(now()).toEqual(settled);
	}, 30_000);

	const slow = (round: number) => ({
		up: 5 * round,
		down: 10 * round,
		commit: 60 * round,
		notice: 20,
	});
	const unsaved = { up: 20, down: 40, commit: 240, notice: 20 };
	const two = ["alpha one two three four", "bravo one two three four"] as const;
	const twins = [two[0], two[0]] as const;

	it.each([
		["slow 1", slow(1), 110, two],
		["slow 2", slow(2), 220, two],
		["slow 3", slow(3), 330, two],
		["slow 4", slow(4), 440, two],
		// The old room has confirmed words no save holds yet.
		["unsaved early", unsaved, 140, two],
		["unsaved", unsaved, 180, two],
		["unsaved late", unsaved, 340, two],
		["two identical lines", unsaved, 340, twins],
	] as const)(
		"keeps each line once when their room starts a new copy (%s)",
		async (_, lag, after, [left, right]) => {
			const file = workspace();
			const a = await file.open("left");
			const b = await file.open("right");
			await wait(60);
			Object.assign(file.lag, lag);
			const typing = Promise.all([a.typeLine(left, 60), b.typeLine(right, 50)]);
			await wait(after);
			file.restart();
			await typing;
			const typed = ["Heading", "Intro", left, right].sort();
			const copies = () =>
				[a.lines, b.lines, file.stored()].map((copy) => copy.sort());
			await until(() =>
				copies().every((copy) => String(copy) === String(typed)),
			);
			await wait(600);
			expect(copies()).toEqual([typed, typed, typed]);
		},
		30_000,
	);
});

describe("a window cut off for longer than the room waits", () => {
	it.each([
		["briefly", 3_000],
		["for longer than the room waits", 12_000],
	])(
		"saves both people's words after the connection returns %s, and says Saved only then",
		async (_, away) => {
			const file = workspace();
			const a = await file.open("left");
			const b = await file.open("right");
			await wait(60);
			Object.assign(file.lag, { up: 10, down: 15, commit: 40, notice: 20 });
			for (const tab of [a, b])
				tab.editor.commands.setTextSelection(
					tab.editor.state.doc.content.size - 1,
				);
			a.offline(true);
			a.room(false);
			let early = "";
			const watch = setInterval(() => {
				for (const [name, tab, word] of [
					["a", a, /alpha/],
					["b", b, /bravo/],
				] as const)
					if (
						tab.status === "Saved" &&
						!early &&
						word.test(tab.lines[1] ?? "") &&
						!word.test(file.stored()[1]!)
					)
						early = `${name} said Saved with ${tab.lines[1]} while the file held ${file.stored()[1]}`;
			}, 5);
			await Promise.all([
				a.type(" alpha one two three", 60),
				b.type(" bravo one two three", 70),
			]);
			await wait(away);
			a.offline(false);
			a.room(true);
			window.dispatchEvent(new Event("online"));
			const copies = () => [a.lines[1], b.lines[1], file.stored()[1]];
			const both = (text?: string) =>
				!!text &&
				/alpha one two three/.test(text) &&
				/bravo one two three/.test(text);
			await until(
				() =>
					copies().every(both) && a.status === "Saved" && b.status === "Saved",
				40_000,
			);
			await wait(600);
			clearInterval(watch);
			const [shown] = copies();
			expect(early).toBe("");
			expect(copies()).toEqual([shown, shown, shown]);
			expect(both(shown)).toBe(true);
			expect([a.status, b.status]).toEqual(["Saved", "Saved"]);
		},
		90_000,
	);

	it("keeps a window open and up to date when the server fails to read the file for a moment", async () => {
		const file = workspace();
		const a = await file.open("left");
		const b = await file.open("right");
		await wait(60);
		b.flaky.reads = 3;
		await a.typeLine("alpha line", 5);
		await until(() => file.stored().includes("alpha line"));
		await wait(300);
		expect(
			b.root.querySelector("[hidden] .tiptap, .tiptap[hidden]"),
		).toBeNull();
		expect(b.editor.isEditable).toBe(true);
		await until(() => b.lines.includes("alpha line"), 15_000);
		expect(b.lines).toEqual(["Heading", "Intro", "alpha line"]);
		await b.typeLine("bravo line", 5);
		await until(
			() =>
				file.stored().includes("bravo line") &&
				a.lines.includes("bravo line") &&
				b.status === "Saved",
		);
		expect([a.lines, b.lines, file.stored()]).toEqual([
			["Heading", "Intro", "alpha line", "bravo line"],
			["Heading", "Intro", "alpha line", "bravo line"],
			["Heading", "Intro", "alpha line", "bravo line"],
		]);
	}, 40_000);
});

describe("suggested changes in two windows", () => {
	type Tab = Awaited<ReturnType<ReturnType<typeof workspace>["open"]>>;
	const said = (tab: Tab) =>
		suggestionsIn(tab.editor.state.doc).map(({ by, added, removed }) =>
			[by, added, removed].join("|"),
		);
	it("of formatting are open to the other and leave the saved text as it was", async () => {
		const file = workspace("The first plan");
		const a = await file.open("ana");
		const b = await file.open("bo");
		await until(() => !!a.editor.storage.suggesting.me);
		const plain = (text: string) => {
			expect(file.stored()).toEqual(["Heading", text]);
			expect(JSON.stringify(file.last().richText)).not.toMatch(/heading"|bold/);
		};
		const formats = (tab: Tab) =>
			suggestionsIn(tab.editor.state.doc).map(
				({ formatted, styles }) => `${formatted}|${styles.join()}`,
			);
		a.editor.storage.suggesting.on = true;
		a.editor.commands.setTextSelection({ from: 14, to: 19 });
		a.editor.commands.toggleBold();
		a.editor.commands.toggleHeading({ level: 2 });
		await until(() => formats(b).length === 2 && !!file.last().suggested);
		expect(formats(b)).toEqual(["The first plan|heading 2", "first|bold"]);
		plain("The first plan");
		// Bo writes in the middle of the word, then refuses.
		b.editor.commands.setTextSelection(16);
		await b.type("XY", 5);
		await until(() => a.lines.includes("The fiXYrst plan"));
		b.editor.view.dispatch(decideSuggestions(b.editor.state.tr, false));
		await until(() => !formats(a).length && !file.last().suggested);
		plain("The fiXYrst plan");
		a.close();
		b.close();
	}, 30_000);

	it("travel, save beside the text, and survive other edits", async () => {
		const file = workspace("The first plan");
		const a = await file.open("ana");
		const b = await file.open("bo");
		const start = ["Heading", "The first plan"];
		await until(
			() =>
				!!a.editor.storage.suggesting.me && !!b.editor.storage.suggesting.me,
		);
		a.editor.storage.suggesting.on = true;
		b.editor.storage.suggesting.on = true;
		// Both suggest at once, in one line.
		a.editor.commands.setTextSelection({ from: 14, to: 19 });
		b.editor.commands.setTextSelection(b.editor.state.doc.content.size - 1);
		await Promise.all([a.type("second", 5), b.type(" for May", 5)]);
		a.editor.commands.splitBlock();
		const both = ["ana|second\n|first", "bo| for May|"];
		await until(() => said(a).length === 2 && said(b).length === 2);
		await until(() => file.last().suggested != null);
		await wait(400);
		expect(said(b)).toEqual(said(a));
		expect(file.stored()).toEqual(start);
		// An agent that knows nothing of suggestions adds a line.
		await file.agent("From an agent");
		await until(
			() =>
				a.lines.includes("From an agent") && b.lines.includes("From an agent"),
		);
		expect(said(a)).toEqual(both);
		// Without a connection, words stay and arrive later.
		a.offline(true);
		a.editor.commands.setTextSelection(3);
		await a.type("XY", 5);
		b.editor.storage.suggesting.on = false;
		b.editor.commands.setTextSelection(1);
		await b.type("My ", 5);
		await wait(300);
		a.offline(false);
		await until(
			() => said(b).length === 3 && a.lines[0]!.startsWith("My "),
			20_000,
		);
		const all = ["ana|XY|", ...both];
		expect(said(a)).toEqual(all);
		// Bo accepts one, and takes it back.
		const list = suggestionsIn(b.editor.state.doc);
		b.editor.view.dispatch(
			decideSuggestions(b.editor.state.tr, true, [list[1]!]),
		);
		await until(() => file.stored().includes("The second"));
		expect(file.stored()).toEqual([
			"My Heading",
			"The second",
			" plan",
			"From an agent",
		]);
		expect(said(a)).toEqual([all[0], all[2]]);
		b.editor.commands.undo();
		await until(() => file.stored().includes("The first plan"));
		expect(said(a)).toEqual(all);
		a.close();
		b.close();
		// Later, and in a room that has no copy.
		file.restart();
		const c = await file.open("cy");
		await until(() => said(c).length === 3);
		expect(said(c)).toEqual(all);
		expect(c.lines[0]).toBe("My HeXYading");
		c.close();
	}, 40_000);

	it("turn a line into a list and add a column while someone else writes there", async () => {
		const file = workspace("The first plan");
		const a = await file.open("ana");
		const b = await file.open("bo");
		await until(() => !!a.editor.storage.suggesting.me);
		b.editor.commands.insertContentAt(b.editor.state.doc.content.size, {
			type: "table",
			content: ["one", "two"].map((value) => ({
				type: "tableRow",
				content: [
					{
						type: "tableCell",
						content: [
							{ type: "paragraph", content: [{ type: "text", text: value }] },
						],
					},
				],
			})),
		});
		await until(() => a.editor.getText().includes("two"));
		a.editor.storage.suggesting.on = true;
		a.editor.commands.setTextSelection(14);
		b.editor.commands.setTextSelection(24);
		const typed = b.type(" for May", 20);
		a.editor.commands.toggleBulletList();
		a.editor.commands.setTextSelection(a.editor.state.doc.content.size - 6);
		a.editor.commands.addColumnAfter();
		await typed;
		const kinds = (tab: typeof a) =>
			suggestionsIn(tab.editor.state.doc).map(
				({ added, styles }) => added + styles.join(),
			);
		const both = ["a bulleted list", "[tableCell]"];
		await until(
			() =>
				kinds(b).length === 2 && a.editor.getText().includes("plan for May"),
		);
		expect(kinds(a)).toEqual(both);
		expect(kinds(b)).toEqual(both);
		await until(() => file.stored()[1] === "The first plan for May");
		const text = () => JSON.stringify(file.last().richText);
		expect(text()).not.toContain("bulletList");
		expect(text().match(/tableCell/g)).toHaveLength(2);
		b.editor.view.dispatch(decideSuggestions(b.editor.state.tr, false));
		await until(() => !kinds(a).length && !file.last().suggested);
		expect(a.editor.getJSON()).toEqual(b.editor.getJSON());
		expect(a.editor.getHTML()).not.toContain("<ul");
		a.close();
		b.close();
	}, 40_000);

	it("come from someone who may only comment, and change nothing else", async () => {
		const file = workspace("The first plan");
		const a = await file.open("ana");
		const c = await file.open("cy", null, false, undefined, true);
		const mode = () =>
			c.root.querySelector<HTMLButtonElement>(".doc-suggest-mode");
		await until(() => mode()?.hidden === false);
		expect(c.editor.isEditable).toBe(false);
		mode()!.click();
		expect(c.editor.isEditable).toBe(true);
		c.editor.commands.setTextSelection({ from: 14, to: 19 });
		await c.type("second", 5);
		await until(() => said(a).join() === "cy|second|first");
		expect(said(a)).toEqual(["cy|second|first"]);
		expect(file.stored()).toEqual(["Heading", "The first plan"]);
		// Both write on, also in the same line.
		a.editor.commands.setTextSelection(a.editor.state.doc.content.size - 1);
		c.editor.commands.setTextSelection(10);
		await Promise.all([
			a.type(" for the whole of May", 12),
			(async () => {
				await c.type("Really ", 25);
				c.editor.commands.splitBlock();
				await c.type("so ", 25);
			})(),
		]);
		const all = ["cy|Really \nso |", "cy|second|first"];
		await until(() => said(a).length === 2 && c.lines.join().includes("May"));
		await until(() => c.status !== "Saving…");
		expect(said(a)).toEqual(all);
		expect(said(c)).toEqual(all);
		expect(file.stored()).toEqual([
			"Heading",
			"The first plan for the whole of May",
		]);
		// What Ana accepted is text now: Cy cannot take that back.
		a.editor.view.dispatch(
			decideSuggestions(a.editor.state.tr, true, [
				suggestionsIn(a.editor.state.doc)[1]!,
			]),
		);
		await until(() => said(c).length === 1);
		for (let count = 0; count < 12; count++) c.editor.commands.undo();
		await wait(600);
		expect(file.stored()).toEqual([
			"Heading",
			"The second plan for the whole of May",
		]);
		expect(file.refusals).toEqual([]);
		// Words that were not saved are there again, as suggestions.
		c.offline(true);
		c.editor.commands.setTextSelection(1);
		await c.type("Kept ", 5);
		await until(() => !!c.draft);
		const { draft } = c;
		c.close();
		const back = await file.open("cy", draft, false, undefined, true);
		await until(() => said(a).some((one) => one.startsWith("cy|Kept |")));
		expect(back.editor.isEditable).toBe(true);
		expect(file.stored()[0]).toBe("Heading");
		expect(file.refusals).toEqual([]);
		back.close();
		a.close();
	}, 40_000);
});
