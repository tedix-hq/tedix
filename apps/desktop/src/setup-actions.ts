import { computer } from "./computer";
import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import { manageCli, restoreCli } from "./cli";
import { harnessTarget } from "./harness-target";
import { codexPluginAccounts } from "./plugin-account";
import {
	isSetupAction,
	type SetupAction,
	type SetupHost,
} from "./setup-action-types";
import {
	selectOrganization,
	signInOrganization,
} from "./setup-organization-actions";
import { cancelled, changed, steps, stops } from "./setup-runtime";
import { setSessionReporting } from "./setup-session-actions";
import { organization, readConnectionGrants } from "./setup-sign-ins";
import { appSignIn, refreshSetup } from "./setup-state";
import { step } from "./setup-step";
import { isCodeProject, saveProjectFolder } from "./setup-tasks";
import { runToolAction } from "./setup-tool-actions";

/** Carries out one button of the checklist. */
export async function setupAction(
	action: SetupAction,
	id: string,
	host: SetupHost,
): Promise<void> {
	if (!isSetupAction(action)) return;
	const { chooseFolder, appSignIn: signInToApp, linkMac, openSignIn } = host;
	if (action === "check" && id === "chatgpt")
		return step("check:chatgpt", async (say) => {
			say("Checking ChatGPT sign-in and recent calls…");
			if (!(await readConnectionGrants()))
				throw new Error(
					"Couldn’t refresh ChatGPT. Check your Tedix sign-in and try again.",
				);
			return "Checked ChatGPT";
		});
	if (action === "check" && id === "codex")
		return step("check:codex", async (say) => {
			const { command } = harnessTarget("codex");
			if (!command) throw new Error("Open ChatGPT and sign in to Codex first.");
			say("Reading your Tedix profile through Codex…");
			const [account] = await codexPluginAccounts(command, "preferred");
			if (!account) throw new Error("Choose a Tedix account in Codex.");
			return `Tedix plugin passed the preferred account check · ${new Date().toLocaleString()}`;
		});
	if (action === "check") return refreshSetup(true);
	if (action === "app-sign-in")
		return step(action, async (say) => {
			say(appSignIn.waiting ? "Opening your browser…" : "Starting sign-in…");
			await signInToApp();
			return "Sign-in started.";
		});
	if (action === "link-mac")
		return step(action, async (say) => {
			say(`Linking this ${computer}…`);
			return `Linked as ${await linkMac()}.`;
		});
	if (action === "open-sign-in") {
		const pending = ["account", DESKTOP_LINK_TOOL, "run"].some((kind) =>
			id.startsWith(`${kind}:`),
		)
			? steps[id]
			: undefined;
		const openable =
			pending &&
			(pending.working || pending.error) &&
			(!pending.organization || pending.organization === organization())
				? pending.address
				: undefined;
		const url = openable ? URL.parse(openable) : undefined;
		if (url && url.protocol === "https:" && !url.username && !url.password)
			return openSignIn(url.href);
		return;
	}
	if (action === "cancel") {
		if (stops[id]) cancelled.add(id);
		return stops[id]?.();
	}
	if (action === "choose-folder") {
		const repo = await chooseFolder();
		if (!repo) return changed();
		if (!isCodeProject(repo))
			steps.folder = {
				error:
					"Code tasks need a project folder that holds code managed with Git, and this folder does not. Choose another folder, or choose Use without a folder: agents then run every task that needs no code.",
			};
		else {
			delete steps.folder;
			saveProjectFolder(repo);
		}
		return changed();
	}
	if (action === "clear-folder") {
		delete steps.folder;
		saveProjectFolder("");
		return changed();
	}
	if (action === "manage-cli" || action === "restore-cli") {
		await step("cli", (say) =>
			action === "manage-cli" ? manageCli(say) : restoreCli(say),
		);
		return refreshSetup(false);
	}
	if (action === "select-organization") return selectOrganization(id);
	if (action === "sign-in" || action === "add-organization")
		return signInOrganization(action === "sign-in");
	if (action === "sessions-on" || action === "sessions-off")
		return setSessionReporting(id, action === "sessions-on");
	return runToolAction(action, id, host);
}
