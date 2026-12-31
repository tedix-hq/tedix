import type { Machine } from "@tedix/api-contract/schemas/machines";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import { sourceTarget, type WorkspaceSource } from "@/lib/workspace-sources";
import { germanCopy } from "@/shared/os-copy-de";

function githubPath(source: WorkspaceSource) {
	const target = sourceTarget(source);
	if (target?.kind !== "link") return null;
	const url = URL.parse(target.href);
	return url?.origin === "https://github.com" && !url.username && !url.password
		? url.pathname
		: null;
}

/** Only PRs in repositories explicitly linked to this workspace can open. */
export function linkedPullRequests(sources: readonly WorkspaceSource[]) {
	const repositories = new Set(
		sources.flatMap((source) => {
			if (
				source.providerId !== "github" ||
				source.resourceType !== "repository"
			)
				return [];
			const path = githubPath(source);
			const name = path && /^\/([a-z\d-]+\/[\w.-]+?)\/?$/i.exec(path)?.[1];
			return name ? [name.toLowerCase().replace(/\.git$/, "")] : [];
		}),
	);
	const requests = new Map<string, { path: string; title: string }>();
	for (const source of sources) {
		const path = githubPath(source);
		const match =
			path && /^\/(([a-z\d-]+\/[\w.-]+)\/pull\/([1-9]\d*))\/?$/i.exec(path);
		if (match && repositories.has(match[2]!.toLowerCase()))
			requests.set(match[1]!.toLowerCase(), {
				path: match[1]!,
				title: `${match[2]} #${match[3]}`,
			});
	}
	return {
		requests: [...requests.values()],
		hasRepository: repositories.size > 0,
	};
}

export function supportsDevice(machine: Machine) {
	return Boolean(
		machine.device &&
		machine.online &&
		machine.machineTools.includes("read_health"),
	);
}

export function supportsTerminal(machine: Machine, userId: string | undefined) {
	return Boolean(
		userId &&
		machine.device?.linkedBy.userId === userId &&
		machine.online &&
		machine.machineTools.includes("terminal_open") &&
		machine.machineTools.includes("terminal_read") &&
		machine.machineTools.includes("terminal_write") &&
		machine.machineTools.includes("terminal_close"),
	);
}

export function useChatPanelConnections(
	workspaceId: string | null,
	enabled: boolean,
) {
	const machines = useQuery({
		...osQuery.machines.list.queryOptions(),
		enabled,
		staleTime: 10_000,
	});
	const profile = useQuery({ ...userProfileQueryOptions(), enabled });
	const links = useQuery({
		...workspaceResourcesQueryOptions(workspaceId ?? ""),
		enabled: enabled && !!workspaceId,
	});
	const list = machines.isError ? [] : (machines.data?.machines ?? []);
	const { requests, hasRepository } = linkedPullRequests(
		workspaceId && !links.isError ? (links.data?.items ?? []) : [],
	);
	return {
		terminals: list.filter(
			(machine) =>
				!profile.isError && supportsTerminal(machine, profile.data?.id),
		),
		devices: list.filter(supportsDevice),
		requests,
		terminalReason:
			machines.isError || profile.isError
				? germanCopy(
						"Couldn't check your terminal connection.",
						"Die Terminalverbindung konnte nicht geprüft werden.",
					)
				: machines.isPending || profile.isPending
					? germanCopy(
							"Checking your terminal connection…",
							"Terminalverbindung wird geprüft …",
						)
					: germanCopy(
							"Needs a computer of yours that runs tasks. Set one up under Computers.",
							"Richte unter „Computer“ einen eigenen Computer ein, der Aufgaben ausführt.",
						),
		deviceReason: machines.isError
			? germanCopy(
					"Couldn't check connected devices.",
					"Verknüpfte Geräte konnten nicht geprüft werden.",
				)
			: machines.isPending
				? germanCopy(
						"Checking connected devices…",
						"Verknüpfte Geräte werden geprüft …",
					)
				: germanCopy(
						"Needs a computer that runs tasks. Set one up under Computers.",
						"Richte unter „Computer“ einen Computer ein, der Aufgaben ausführt.",
					),
		pullRequestReason: !workspaceId
			? germanCopy(
					"Works in a workspace chat with a linked GitHub repository.",
					"Verfügbar in Chats eines Arbeitsbereichs mit verknüpftem GitHub-Repository.",
				)
			: links.isError
				? germanCopy(
						"Couldn't check this workspace's linked repositories.",
						"Die verknüpften Repositories dieses Arbeitsbereichs konnten nicht geprüft werden.",
					)
				: links.isPending
					? germanCopy(
							"Checking workspace links…",
							"Verknüpfungen des Arbeitsbereichs werden geprüft …",
						)
					: hasRepository
						? germanCopy(
								"Link a pull request from this workspace's repository.",
								"Verknüpfe einen Pull Request aus dem Repository dieses Arbeitsbereichs.",
							)
						: germanCopy(
								"Link a GitHub repository to this workspace.",
								"Verknüpfe ein GitHub-Repository mit diesem Arbeitsbereich.",
							),
	};
}

export type ChatPanelConnections = ReturnType<typeof useChatPanelConnections>;
