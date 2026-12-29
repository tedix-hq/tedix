import { createHash, randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
	createEditTool,
	createReadTool,
} from "@earendil-works/pi-durable/tools";
import {
	type FolderChange,
	type FolderChangePreview,
	folderChangeExcerpt,
	isSecretFolderFile,
} from "@tedix/api-contract/schemas/local-folder";
import { folderMedia } from "./local-folder-media";
import ignore, { type Ignore } from "ignore";

/**
 * The files of the folder a person chose, for the chats of its workspace.
 * Every path is resolved with its links followed and must end up inside that
 * folder. Nothing here deletes a file, except undoing one a chat created.
 */

const LIST_LIMIT = 200;
const SEARCH_LIMIT = 50;
const SEARCH_FILE_BYTES = 1024 * 1024;
const LINE_CHARS = 240;
const TEXT_BYTES = 2 * 1024 * 1024;
/** A photo or a PDF, which is made smaller or read for its text. */
const MEDIA_BYTES = 50 * 1024 * 1024;
/** One read, small enough for the memory of a model on this Mac. */
const READ_LINES = 400;
const READ_BYTES = 16 * 1024;
/** A walk that takes longer stops and says so. */
const WALK_MS = 4_000;
const WALK_ENTRIES = 20_000;
const KEPT_CHANGES = 100;

const ALWAYS_SKIPPED = new Set([".git", "node_modules", ".DS_Store"]);

type Edit = { oldText: string; newText: string };
type Input = Record<string, unknown>;
interface SavedChange {
	path: string;
	/** Null when the chat created the file. */
	before: string | null;
	after: string;
}

const readTool = createReadTool({ maxLines: READ_LINES, maxBytes: READ_BYTES });
const editTool = createEditTool();

const digest = (text: string) =>
	createHash("sha256").update(text).digest("hex");
const optional = (value: unknown) =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

function text(value: unknown, name: string): string {
	if (typeof value !== "string") throw new Error(`Give ${name} as text.`);
	return value;
}

/** The only fields Pi's tools read from their host, for one text file. */
function toolHost(env: unknown) {
	return { env, agent: async () => ({}), models: {} } as never;
}

/** The part of a text from a line on, as large as one read of a file. */
function textPart(text: string, startLine: unknown) {
	const lines = text.split("\n");
	const first = typeof startLine === "number" ? Math.max(1, startLine) : 1;
	let last = first - 1;
	let bytes = 0;
	while (last < lines.length && last - first + 1 < READ_LINES) {
		bytes += Buffer.byteLength(lines[last]!) + 1;
		if (bytes > READ_BYTES && last >= first) break;
		last++;
	}
	return {
		text: lines
			.slice(first - 1, last)
			.join("\n")
			.slice(0, READ_BYTES),
		...(last < lines.length ? { note: partNote(lines.length, last + 1) } : {}),
	};
}

const partNote = (lines: number | string, next: number) =>
	`Only a part: the file has ${lines} lines. Continue with startLine ${next}.`;

/** `edits` applied to `current` with Pi's matching, without touching a file. */
async function edited(path: string, current: string, edits: unknown) {
	let next = current;
	const env = {
		id: `edit:${randomUUID()}`,
		cwd: "/",
		absolutePath: async (name: string) => ({ ok: true, value: name }),
		canonicalPath: async (name: string) => ({ ok: true, value: name }),
		exists: async () => ({ ok: true, value: true }),
		fileInfo: async () => ({ ok: true, value: { kind: "file" } }),
		readTextFile: async () => ({ ok: true, value: current }),
		writeFile: async (_path: string, content: string) => {
			next = content;
			return { ok: true, value: undefined };
		},
	};
	const name = `/${path}`;
	const args = (editTool.prepareArguments?.({ path: name, edits }) ?? {
		path: name,
		edits,
	}) as { path: string; edits: Edit[] };
	try {
		await editTool.execute(args, toolHost(env), BACKGROUND_CONTEXT);
	} catch (error) {
		throw new Error(
			(error instanceof Error ? error.message : String(error)).replaceAll(
				name,
				path,
			),
		);
	}
	return next;
}

/** `changesDir` keeps what a change replaced, so it can be undone. */
export function folderFiles(changesDir: string) {
	/** What each chat last saw of a file, by chat and path. */
	const seen = new Map<string, string>();
	const seenKey = (chat: string, file: string) => `${chat}\n${file}`;

	async function rootOf(folder: string) {
		const root = await realpath(folder).catch(() => undefined);
		if (!root || !(await stat(root)).isDirectory())
			throw new Error(
				`The folder ${basename(folder)} is no longer where it was. The person can put it back or pick it again with Change folder.`,
			);
		return root;
	}

	/** The real location of `path`, which may not exist yet. */
	async function locate(root: string, path: string) {
		// Small models start a path with the chosen folder's own name.
		const [first, ...rest] = path.replace(/^\.\//, "").split("/");
		const own =
			first === basename(root) &&
			!(await lstat(join(root, first)).catch(() => undefined));
		const named = resolve(root, own ? rest.join("/") : path);
		const inside = (target: string) =>
			target === root || target.startsWith(root + sep);
		const outside = () =>
			new Error(
				`Refused: ${path} is outside the folder ${basename(root)}. Only files in that folder can be used here.`,
			);
		// The nearest part that exists decides, so a new file cannot land
		// outside through a linked folder. A link to nothing counts as existing.
		let existing = named;
		const missing: string[] = [];
		while (!(await lstat(existing).catch(() => undefined))) {
			missing.unshift(basename(existing));
			const parent = dirname(existing);
			if (parent === existing) break;
			existing = parent;
		}
		const real = await realpath(existing).catch(() => undefined);
		if (!real) throw new Error(`${path} is a link to a file that is gone.`);
		const target = join(real, ...missing);
		if (!inside(target)) throw outside();
		if (relative(root, target).split(sep).includes(".git"))
			throw new Error("Refused: Git's own files are not used here.");
		// A chat asks by the name it gives, so a link may not hide this one.
		if (isSecretFolderFile(target) && !isSecretFolderFile(path))
			throw new Error(
				`${path} is a link to ${relative(root, target)}. Use that name.`,
			);
		return { target, exists: missing.length === 0 };
	}

	/** Entries below a folder, without what is always skipped or ignored. */
	async function* walk(
		root: string,
		start: string,
		deep: boolean,
		counts: { ignored: number; stopped: boolean },
	) {
		const until = Date.now() + WALK_MS;
		let visited = 0;
		const rulesIn = async (folder: string): Promise<Ignore | undefined> => {
			const rules = await readFile(join(folder, ".gitignore"), "utf8").catch(
				() => undefined,
			);
			return rules === undefined ? undefined : ignore().add(rules);
		};
		type Rule = { base: string; rules: Ignore };
		const above: Rule[] = [];
		for (let folder = start; ; folder = dirname(folder)) {
			const rules = await rulesIn(folder);
			if (rules) above.unshift({ base: folder, rules });
			if (folder === root) break;
		}
		const waiting = [{ folder: start, rules: above }];
		for (const { folder, rules } of waiting) {
			const entries = await readdir(folder, { withFileTypes: true }).catch(
				() => [],
			);
			entries.sort((a, b) => a.name.localeCompare(b.name));
			for (const entry of entries) {
				if (ALWAYS_SKIPPED.has(entry.name)) {
					if (entry.name !== ".DS_Store") counts.ignored++;
					continue;
				}
				if (++visited > WALK_ENTRIES || Date.now() > until) {
					counts.stopped = true;
					return;
				}
				const path = join(folder, entry.name);
				const directory = entry.isDirectory();
				let hidden = false;
				for (const { base, rules: rule } of rules) {
					const name = relative(base, path) + (directory ? "/" : "");
					const result = rule.test(name);
					if (result.ignored) hidden = true;
					else if (result.unignored) hidden = false;
				}
				if (hidden) {
					counts.ignored++;
					continue;
				}
				yield { path, directory, link: entry.isSymbolicLink() };
				if (directory && deep) {
					const own = await rulesIn(path);
					waiting.push({
						folder: path,
						rules: own ? [...rules, { base: path, rules: own }] : rules,
					});
				}
			}
		}
	}

	const cutNote = (
		shown: number,
		total: number,
		counts: { ignored: number; stopped: boolean },
	) => {
		const notes = [];
		if (counts.stopped)
			notes.push(
				"This folder is large, so the search stopped early. Name a folder inside it with path.",
			);
		else if (total > shown)
			notes.push(
				`Showing ${shown} of ${total}. Search by name or text to find the others.`,
			);
		if (counts.ignored)
			notes.push(
				`${counts.ignored} left out: node_modules, .git or named in .gitignore.`,
			);
		return notes.length ? { note: notes.join(" ") } : {};
	};

	async function list(folder: string, input: Input) {
		const root = await rootOf(folder);
		const { target } = await locate(root, optional(input.path) ?? ".");
		const info = await stat(target).catch(() => undefined);
		if (!info)
			throw new Error(
				`There is no folder ${String(input.path)} in ${basename(root)}. List without a path to see what is there.`,
			);
		if (!info.isDirectory())
			throw new Error(`${String(input.path)} is a file. Read it instead.`);
		const counts = { ignored: 0, stopped: false };
		const found = [];
		let total = 0;
		for await (const entry of walk(root, target, false, counts)) {
			total++;
			if (found.length < LIST_LIMIT) found.push(entry);
		}
		return {
			entries: await Promise.all(
				found.map(async ({ path, directory, link }) => {
					const name = relative(root, path);
					if (directory) return `${name}/`;
					if (link) return `${name} (a link)`;
					const file = await stat(path).catch(() => undefined);
					return file
						? `${name} (${file.size} bytes, ${file.mtime.toISOString().slice(0, 10)})`
						: name;
				}),
			),
			...cutNote(found.length, total, counts),
		};
	}

	async function search(folder: string, input: Input) {
		const root = await rootOf(folder);
		const name = optional(input.name)?.toLowerCase();
		const wanted = optional(input.text)?.toLowerCase();
		if (!name && !wanted)
			throw new Error("Give name, text or both to search for.");
		const { target } = await locate(root, optional(input.path) ?? ".");
		const counts = { ignored: 0, stopped: false };
		const matches: string[] = [];
		let total = 0;
		const add = (match: string) => {
			total++;
			if (matches.length < SEARCH_LIMIT) matches.push(match);
		};
		for await (const { path, directory, link } of walk(
			root,
			target,
			true,
			counts,
		)) {
			const shown = relative(root, path);
			if (name && !basename(path).toLowerCase().includes(name)) continue;
			if (!wanted) {
				add(directory ? `${shown}/` : shown);
				continue;
			}
			// A chat may look for a file by its name this way too.
			if (!name && basename(path).toLowerCase().includes(wanted))
				add(directory ? `${shown}/` : shown);
			if (directory || link || isSecretFolderFile(path)) continue;
			const info = await stat(path).catch(() => undefined);
			if (!info?.isFile() || info.size > SEARCH_FILE_BYTES) continue;
			const content = await readFile(path, "utf8").catch(() => "");
			if (!content.toLowerCase().includes(wanted) || content.includes("\0"))
				continue;
			for (const [index, line] of content.split("\n").entries())
				if (line.toLowerCase().includes(wanted))
					add(`${shown}:${index + 1}: ${line.trim().slice(0, LINE_CHARS)}`);
		}
		return { matches, ...cutNote(matches.length, total, counts) };
	}

	/** The whole text of a file, or undefined when it does not exist. */
	async function current(root: string, path: string) {
		const { target, exists } = await locate(root, path);
		if (!exists) return { target, content: undefined };
		const info = await stat(target);
		if (info.isDirectory()) throw new Error(`${path} is a folder.`);
		if (!info.isFile() || info.size > TEXT_BYTES)
			throw new Error(`${path} is too large to open as text here.`);
		const content = await readFile(target, "utf8");
		if (content.includes("\0"))
			throw new Error(
				`${path} is not a text file. The person can attach it to the chat with the + button instead.`,
			);
		return { target, content };
	}

	/** A picture, or the text of a PDF or Word file. */
	async function media(root: string, path: string, input: Input) {
		const { target, exists } = await locate(root, path);
		const info = exists ? await stat(target) : undefined;
		if (!info?.isFile()) return;
		if (info.size > MEDIA_BYTES) throw new Error(`${path} is too large here.`);
		const page = typeof input.page === "number" ? input.page : undefined;
		const found = await folderMedia(path, target, page);
		if (!found) return;
		const name = relative(root, target);
		return "picture" in found
			? { path: name, picture: found.picture }
			: { path: name, ...textPart(found.text, input.startLine) };
	}

	async function read(folder: string, chat: string, input: Input) {
		const root = await rootOf(folder);
		const path = text(input.path, "path");
		const shown = await media(root, path, input);
		if (shown) return shown;
		const { target, content } = await current(root, path);
		if (content === undefined)
			throw new Error(`There is no file ${path}. List the folder to see it.`);
		const result = await readTool.execute(
			{
				path: target,
				...(typeof input.startLine === "number"
					? { offset: input.startLine }
					: {}),
			},
			toolHost(new NodeExecutionEnv({ cwd: root })),
			BACKGROUND_CONTEXT,
		);
		seen.set(seenKey(chat, target), digest(content));
		const cut = result.diagnostics?.find(({ code }) => code === "truncated");
		const lines = /Showing lines \d+-(\d+) of (\d+)/.exec(cut?.message ?? "");
		return {
			path: relative(root, target),
			text: String(result.structuredOutput ?? ""),
			...(lines
				? {
						note: partNote(lines[2]!, Number(lines[1]) + 1),
					}
				: {}),
		};
	}

	/** What a change would do, refused when the file moved on meanwhile. */
	async function plan(folder: string, chat: string, input: Input) {
		const root = await rootOf(folder);
		const path = text(input.path, "path");
		const { target, content } = await current(root, path);
		const known = seen.get(seenKey(chat, target));
		if (content !== undefined && known && known !== digest(content))
			throw new Error(
				`${path} changed since this chat read it, so nothing was changed. Read it again first.`,
			);
		let after: string;
		if (input.edits !== undefined) {
			if (content === undefined) throw new Error(`There is no file ${path}.`);
			after = await edited(path, content, input.edits);
		} else {
			after = text(input.content, "content");
			if (content !== undefined && !known)
				throw new Error(
					`${path} already exists. Read it first, then change it.`,
				);
		}
		if (content === after)
			throw new Error(`This would not change ${path}. Nothing was written.`);
		if (content === undefined && known)
			throw new Error(
				`${path} is no longer in the folder, so nothing was changed.`,
			);
		return { root, target, path: relative(root, target), content, after };
	}

	async function preview(
		folder: string,
		chat: string,
		input: Input,
	): Promise<FolderChangePreview> {
		const { target, path, content, after } = await plan(folder, chat, input);
		// An approval can take minutes; the file must still be this one then.
		if (content !== undefined) seen.set(seenKey(chat, target), digest(content));
		return {
			path,
			created: content === undefined,
			...folderChangeExcerpt(content ?? "", after),
		};
	}

	/** Replaces a file in one step and keeps its permissions. */
	async function replace(target: string, content: string) {
		const mode = (await stat(target).catch(() => undefined))?.mode;
		const temporary = join(dirname(target), `.tedix-${randomUUID()}`);
		try {
			const file = await open(temporary, "wx", mode);
			try {
				await file.writeFile(content);
			} finally {
				await file.close();
			}
			await rename(temporary, target);
		} finally {
			await rm(temporary, { force: true });
		}
	}

	const changeFile = (id: string) => {
		if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Unknown change.");
		return join(changesDir, `${id}.json`);
	};

	async function keepChange(change: SavedChange) {
		await mkdir(changesDir, { recursive: true, mode: 0o700 });
		const changeId = randomUUID();
		await writeFile(changeFile(changeId), JSON.stringify(change), {
			mode: 0o600,
		});
		const kept = await Promise.all(
			(await readdir(changesDir)).map(async (name) => {
				const path = join(changesDir, name);
				return { path, at: (await stat(path)).mtimeMs };
			}),
		);
		kept.sort((a, b) => b.at - a.at);
		for (const { path } of kept.slice(KEPT_CHANGES))
			await rm(path, { force: true });
		return changeId;
	}

	async function change(
		folder: string,
		chat: string,
		input: Input,
	): Promise<FolderChange> {
		const { target, path, content, after } = await plan(folder, chat, input);
		const changeId = await keepChange({
			path: target,
			before: content ?? null,
			after,
		});
		await mkdir(dirname(target), { recursive: true });
		await replace(target, after);
		seen.set(seenKey(chat, target), digest(after));
		return { path, created: content === undefined, changeId };
	}

	async function undo(folder: string, changeId: string) {
		const root = await rootOf(folder);
		const saved = JSON.parse(
			await readFile(changeFile(changeId), "utf8").catch(() => {
				throw new Error(
					"This change was already undone, or it is too old to undo.",
				);
			}),
		) as SavedChange;
		const { target, content } = await current(root, saved.path);
		if (content !== saved.after)
			throw new Error("The file changed again since, so it was left alone.");
		if (saved.before === null) await rm(target);
		else await replace(target, saved.before);
		await rm(changeFile(changeId), { force: true });
		return { path: relative(root, target) };
	}

	/** A file of the folder that exists, for opening it on the Mac. */
	async function find(folder: string, path: string) {
		const root = await rootOf(folder);
		const { target, exists } = await locate(root, path);
		if (!exists) throw new Error(`${path} is no longer in the folder.`);
		return target;
	}

	return { list, search, read, preview, change, undo, find };
}
