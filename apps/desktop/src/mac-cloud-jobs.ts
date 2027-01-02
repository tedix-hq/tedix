import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import {
	type WorkExecutor,
	workExecutorReference,
} from "@tedix/api-contract/schemas/work-execution";
import { WORK_EXECUTOR_LABELS } from "@tedix/api-contract/utils/work-executor-label";
import type { MacAccount } from "./mac-cloud";
import type { JobOwner, JobPlace, StartRequest } from "./mac-handoff";
import { isOsPage } from "./navigation";
import { osCall } from "./os-call";

const agents = Object.entries(WORK_EXECUTOR_LABELS).filter(
	([executor]) => executor !== "human" && executor !== "any-local",
) as [WorkExecutor, string][];

/** Every agent a job can be meant for, ready now or not. */
export const JOB_AGENTS = agents.map(([, label]) => label);

type Named = { id: string; name: string };

/** The workspace of the page the person has open. */
function openWorkspace(page: URL): string | undefined {
	return (
		/^\/workspace\/([^/]+)/.exec(page.pathname)?.[1] ??
		page.searchParams.get("workspace") ??
		undefined
	);
}

/** Whose jobs Control Mac may tell about now. Nothing when signed out. */
export function jobOwner(account: MacAccount): JobOwner | undefined {
	if (account === "local") return { account: "", organization: "" };
	if (account === "signed-out" || !account.email || !isOsPage(account.page))
		return;
	return {
		account: account.email,
		organization: new URL(account.page).origin,
	};
}

/**
 * The person's own Tedix Cloud as a place for jobs: the project they name,
 * else the only project of the open workspace, else that workspace.
 */
export async function cloudPlace(
	account: () => MacAccount,
	request: StartRequest,
	show: (path: string, organization: string) => void,
	send = osCall,
): Promise<JobPlace | { missing: string }> {
	const signedIn = account();
	if (typeof signedIn === "string" || !isOsPage(signedIn.page))
		return { missing: "Sign in to Tedix first. Then an agent can take this." };
	const { session, email } = signedIn;
	const page = new URL(signedIn.page);
	const call = <T>(path: string, input: object) => {
		const now = account();
		if (typeof now === "string" || now.email !== email)
			throw Error("Another account is signed in.");
		return send<T>(session, page.origin, path, input);
	};
	const asked = request.who.toLowerCase();
	const [executor, label] = agents.find(([, name]) =>
		`${name.toLowerCase()} `.startsWith(`${asked} `),
	)!;

	const findFiling = async (): Promise<
		Pick<JobPlace, "where" | "filing" | "job"> | { missing: string }
	> => {
		const { job, project } = request;
		if (project) {
			const { data } = await call<{ data: Named[] }>("projects/list", {
				search: project.name,
				status: "active",
				limit: 20,
			});
			const exact = data.filter(
				({ name }) => name.toLowerCase() === project.name.toLowerCase(),
			);
			const found = exact.length ? exact : data;
			if (found.length === 1)
				return {
					where: `project ${found[0]!.name}`,
					filing: { projectId: found[0]!.id },
					job: project.job,
				};
			return {
				missing: found.length
					? `More than one project fits “${project.name}”. Say its full name.`
					: `I can't find a project named “${project.name}”.`,
			};
		}
		const workspaceId = openWorkspace(page);
		if (!workspaceId)
			return {
				missing:
					"Open the workspace this belongs to in Tedix, or name a project.",
			};
		const { items } = await call<{ items: { projectId: string }[] }>(
			"osWorkspaces/work/listProjects",
			{ workspaceId, status: "active", limit: 2 },
		);
		if (items.length === 1) {
			const { projectId } = items[0]!;
			const { data } = await call<{ data: Named[] }>("projects/list", {
				ids: [projectId],
				limit: 1,
			});
			if (data[0])
				return {
					where: `project ${data[0].name}`,
					filing: { projectId },
					job,
				};
		}
		const { workspace } = await call<{ workspace: Named }>(
			"osWorkspaces/workspaces/get",
			{ workspaceId },
		);
		return {
			where: `workspace ${workspace.name}`,
			filing: { workspaceId },
			job,
		};
	};

	// Tedi works in the cloud; the others need a computer that runs them.
	const canTake = async () => {
		if (executor === "tedi") return true;
		const { data } = await call<{
			data: Pick<DispatcherHealthReport, "executor" | "running" | "stale">[];
		}>("dispatcherHealth/list", {});
		return data.some(
			(lane) =>
				lane.running &&
				!lane.stale &&
				(lane.executor === executor || lane.executor === "any-local"),
		);
	};
	const [filing, ready] = await Promise.all([findFiling(), canTake()]);
	if (!ready)
		return {
			missing: `No computer that runs ${label} is connected to Tedix right now, so nobody can take this. Tedi can: say “Ask Tedi to …”.`,
		};
	if ("missing" in filing) return filing;
	return {
		...filing,
		agent: { label, reference: workExecutorReference(executor) },
		call,
		show: (id) => show(`/work/items/${id}`, page.origin),
		pollMs: 10_000,
	};
}
