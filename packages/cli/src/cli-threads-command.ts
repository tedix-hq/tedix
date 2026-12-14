import { topLevelHelp } from "./command-registry";
import type { TedixHomeClient } from "./home-client";
import { type CliOptions } from "./shared";
import { resolveThreadOrganizationId } from "./thread-organization";
import {
	listThreads,
	removeThread,
	renameThread,
	resolveThread,
	setThread,
} from "./thread-store";

export async function prepareCliThread(
	command: string,
	client: TedixHomeClient,
	options: CliOptions,
): Promise<boolean> {
	if (!options.thread && command !== "threads") return false;
	const threadOptions = {
		organizationId: await resolveThreadOrganizationId(client),
	};
	if (command === "threads") {
		const [verb = "list", ...args] = options.positionals ?? [];
		const usage = () => new Error(topLevelHelp("threads"));
		const nameArg = (value: string | undefined) => {
			const name = value?.trim();
			if (!name) throw usage();
			return name;
		};
		if (verb === "list") {
			if (args.length) throw usage();
			const threads = listThreads(threadOptions);
			if (options.json) console.log(JSON.stringify(threads, null, 2));
			else if (!threads.length)
				console.log(
					"No saved conversations in this organization. Use `tedix chat --thread <name>` to create one.",
				);
			else
				for (const t of threads)
					console.log(`  ${t.name}\t${t.conversationId}`);
		} else if (verb === "show") {
			if (args.length !== 1) throw usage();
			const name = nameArg(args[0]);
			const conversationId = resolveThread(name, threadOptions);
			if (!conversationId)
				throw new Error(`No saved conversation named "${name}".`);
			if (options.json)
				console.log(JSON.stringify({ name, conversationId }, null, 2));
			else console.log(conversationId);
		} else if (verb === "rm") {
			if (args.length !== 1) throw usage();
			const name = nameArg(args[0]);
			if (!removeThread(name, threadOptions))
				throw new Error(`No saved conversation named "${name}".`);
			if (options.json)
				console.log(JSON.stringify({ name, removed: true }, null, 2));
			else console.log(`Removed saved conversation "${name}".`);
		} else if (verb === "rename") {
			if (args.length !== 2) throw usage();
			const oldName = nameArg(args[0]);
			const newName = nameArg(args[1]);
			const result = renameThread(oldName, newName, {
				...threadOptions,
				force: options.updateForce,
			});
			if (result === "missing")
				throw new Error(`No saved conversation named "${oldName}".`);
			if (result === "exists")
				throw new Error(
					`A saved conversation named "${newName}" already exists. Use --force to replace it.`,
				);
			if (options.json)
				console.log(
					JSON.stringify({ name: newName, renamedFrom: oldName }, null, 2),
				);
			else
				console.log(`Renamed saved conversation "${oldName}" to "${newName}".`);
		} else throw usage();
		return true;
	}
	const name = options.thread!.trim();
	if (!name) throw new Error("--thread needs a conversation name.");
	options.conversationId =
		resolveThread(name, threadOptions) ??
		`home:cli:thread:${crypto.randomUUID()}`;
	setThread(name, options.conversationId, threadOptions);
	return false;
}
