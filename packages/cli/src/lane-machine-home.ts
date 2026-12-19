import { readMacPdf } from "./machine-pdf";
import {
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
	MACHINE_IMAGE_DATA_PREFIX,
	machineImageData,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import { laneCommand } from "./lane-command";
import { refusedMachineHomePath } from "./lane-machine-refused";

/**
 * Reading the owner's home folder for a tedi: list a folder, read text or
 * preview an image. A path is resolved with its links followed and
 * must end up inside the home folder, outside the Tedix settings folder and
 * outside the places `refusedMachineHomePath` names. This exists only on a
 * machine whose saved runner settings say `machineWriteMode: "allow"`.
 */

const FOLDER_ENTRY_LIMIT = 500;
const FILE_MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_MAX_BYTES = 25 * 1024 * 1024;
export const supportsMachineImageRead = process.platform === "darwin";

export interface MachineHome {
	/** The checked, resolved location of a path such as `~/Downloads`. */
	locate(path: string): Promise<string>;
	listFolder(path: string): Promise<string>;
	readText(path: string): Promise<string>;
	readImage(path: string): Promise<string>;
}

export function machineHome(options: {
	home: string;
	/** The Tedix settings folder; never read, wherever it is. */
	configDir: string;
}): MachineHome {
	const inside = (parent: string, path: string) =>
		path === parent || path.startsWith(parent + sep);

	/** The path's parts below `root`, or undefined when it is not inside. */
	const below = (root: string, path: string) =>
		inside(root, path)
			? path.slice(root.length).split(sep).filter(Boolean)
			: undefined;
	const allow = (parts: string[]) => {
		const refused = refusedMachineHomePath(parts);
		if (refused) throw new Error(`Refused: ${refused}`);
	};

	async function locate(path: string): Promise<string> {
		const written = resolve(options.home);
		const home = await realpath(written);
		const named = resolve(
			path === "~"
				? written
				: path.startsWith("~/")
					? join(written, path.slice(2))
					: path,
		);
		// The name is checked before anything is touched, the target after links.
		const parts = below(written, named) ?? below(home, named);
		if (!parts) throw new Error(`Refused: ${path} is outside the home folder`);
		allow(parts);
		const target = await realpath(named).catch(() => {
			throw new Error(`No such folder or file: ${path}`);
		});
		const reached = below(home, target);
		if (!reached)
			throw new Error(`Refused: ${path} leaves the home folder through a link`);
		allow(reached);
		const settings = await realpath(options.configDir).catch(() =>
			resolve(options.configDir),
		);
		if (inside(settings, target))
			throw new Error("Refused: the runner's own settings are not read");
		return target;
	}

	return {
		locate,
		async readImage(path) {
			const file = await locate(path);
			const info = await stat(file);
			if (!info.isFile() || !/\.(?:png|jpe?g|heic|webp|tiff?)$/i.test(file))
				throw new Error(`${path} is not a supported image file`);
			if (info.size > IMAGE_MAX_BYTES)
				throw new Error(`${path} exceeds the 25 MB image limit`);
			const directory = await mkdtemp(join(tmpdir(), "tedix-image-"));
			try {
				const preview = join(directory, "preview.jpg");
				for (const size of [768, 512, 320, 192]) {
					const converted = await laneCommand(
						"/usr/bin/sips",
						[
							"-Z",
							String(size),
							"-s",
							"format",
							"jpeg",
							"-s",
							"formatOptions",
							"low",
							file,
							"--out",
							preview,
						],
						{ timeout: 15_000 },
					);
					if (converted.status !== 0)
						throw new Error(`This machine could not decode ${path}`);
					const result =
						MACHINE_IMAGE_DATA_PREFIX +
						(await readFile(preview)).toString("base64");
					if (machineImageData(result)) return result;
				}
				throw new Error(
					`The preview of ${path} could not fit in a machine result`,
				);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
		async listFolder(path) {
			const folder = await locate(path);
			const entries = await readdir(folder, { withFileTypes: true }).catch(
				(error: NodeJS.ErrnoException) => {
					throw new Error(
						error.code === "ENOTDIR"
							? `${path} is a file; read it with read_file`
							: error.code === "EACCES" || error.code === "EPERM"
								? `This machine does not let its runner read ${path}`
								: `${path} could not be listed`,
					);
				},
			);
			entries.sort((a, b) => a.name.localeCompare(b.name));
			const lines = await Promise.all(
				entries.slice(0, FOLDER_ENTRY_LIMIT).map(async (entry) => {
					const info = await stat(join(folder, entry.name)).catch(
						() => undefined,
					);
					if (info?.isDirectory()) return `folder\t\t\t${entry.name}/`;
					return `file\t${info?.size ?? "?"} bytes\t${info?.mtime.toISOString().slice(0, 16) ?? "?"}\t${entry.name}`;
				}),
			);
			return `${path}: ${entries.length} ${entries.length === 1 ? "entry" : "entries"}${
				entries.length > FOLDER_ENTRY_LIMIT
					? `, the first ${FOLDER_ENTRY_LIMIT} shown`
					: ""
			}\n${lines.join("\n")}`;
		},
		async readText(path) {
			const file = await locate(path);
			const info = await stat(file);
			if (info.isDirectory())
				throw new Error(`${path} is a folder; list it with list_folder`);
			if (process.platform === "darwin" && /\.pdf$/i.test(file)) {
				if (!info.isFile() || info.size > 10 * 1024 * 1024)
					throw new Error("Choose a PDF file up to 10 MiB.");
				return readMacPdf(file, FILE_MAX_BYTES);
			}
			if (info.size > FILE_MAX_BYTES)
				throw new Error(
					`${path} is too large to read as text (${info.size} bytes)`,
				);
			const text = await readFile(file, "utf8").catch(() => {
				throw new Error(`This machine does not let its runner read ${path}`);
			});
			if (text.includes("\0")) throw new Error(`${path} is not a text file`);
			return text;
		},
	};
}
