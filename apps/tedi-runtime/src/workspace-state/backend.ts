// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import type { StateBackend } from "./backend-types";

export type * from "./backend-types";

export class StateBatchOperationError extends Error {
	readonly operation: "replaceInFiles" | "applyEdits";
	readonly rolledBack: boolean;
	readonly rollbackError?: string;

	constructor(options: {
		operation: "replaceInFiles" | "applyEdits";
		message: string;
		rolledBack: boolean;
		rollbackError?: string;
	}) {
		super(options.message);
		this.name = "StateBatchOperationError";
		this.operation = options.operation;
		this.rolledBack = options.rolledBack;
		this.rollbackError = options.rollbackError;
	}
}

export const STATE_METHOD_NAMES = [
	"getCapabilities",
	"readFile",
	"readFileBytes",
	"writeFile",
	"writeFileBytes",
	"appendFile",
	"readJson",
	"writeJson",
	"queryJson",
	"updateJson",
	"exists",
	"stat",
	"lstat",
	"mkdir",
	"readdir",
	"readdirWithFileTypes",
	"find",
	"walkTree",
	"summarizeTree",
	"searchText",
	"searchFiles",
	"replaceInFile",
	"replaceInFiles",
	"rm",
	"cp",
	"mv",
	"symlink",
	"readlink",
	"realpath",
	"resolvePath",
	"glob",
	"diff",
	"diffContent",
	"createArchive",
	"listArchive",
	"extractArchive",
	"compressFile",
	"decompressFile",
	"hashFile",
	"detectFile",
	"removeTree",
	"copyTree",
	"moveTree",
	"planEdits",
	"applyEditPlan",
	"applyEdits",
] as const satisfies readonly (keyof StateBackend)[];

export type StateMethodName = (typeof STATE_METHOD_NAMES)[number];
