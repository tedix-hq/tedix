import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "@/components/kumo/toast";
import type { PanelCommand } from "@/lib/desktop-panel";
import {
	type DesktopShellApi,
	type PanelState,
	desktopShell,
} from "@/lib/desktop-shell";
import { errorMessage } from "@/lib/orpc-error";
import { myWorkspacesDirectoryQueryOptions } from "@/lib/query-options/admin";

// Installed Desktop bridges do not offer IPC unsubscription. Keep one
// listener per bridge while Settings pages subscribe and unsubscribe locally.
const panelListeners = new WeakMap<
	DesktopShellApi,
	Set<(state: PanelState) => void>
>();

export function usePanelState(): {
	api: DesktopShellApi | undefined;
	state: PanelState | undefined;
	error: unknown;
	retrying: boolean;
	retry: () => void;
} {
	const api = desktopShell();
	const [state, setState] = useState<PanelState | undefined>(undefined);
	const [read, setRead] = useState<{ attempt: number; error?: unknown }>({
		attempt: 0,
	});
	const [reading, setReading] = useState(false);
	useEffect(() => {
		if (!api) return;
		let listeners = panelListeners.get(api);
		if (!listeners) {
			const subscribers = new Set<(state: PanelState) => void>();
			api.onState((incoming) => {
				for (const notify of subscribers) notify(incoming);
			});
			panelListeners.set(api, subscribers);
			listeners = subscribers;
		}
		listeners.add(setState);
		return () => {
			listeners.delete(setState);
		};
	}, [api]);
	const attempt = read.attempt;
	useEffect(() => {
		if (!api) return;
		let live = true;
		setReading(true);
		api.state().then(
			(incoming) => {
				if (!live) return;
				setState(incoming);
				setRead((current) => ({ attempt: current.attempt }));
				setReading(false);
			},
			(error: unknown) => {
				if (!live) return;
				setRead((current) => ({ attempt: current.attempt, error }));
				setReading(false);
			},
		);
		return () => {
			live = false;
		};
	}, [api, attempt]);
	const retry = useCallback(
		() => setRead((current) => ({ ...current, attempt: current.attempt + 1 })),
		[],
	);
	// The desktop app knows each organization only by its sign-in id. Show
	// the name the person knows it by, from their own organization list.
	const directory = useQuery({
		...myWorkspacesDirectoryQueryOptions({ limit: 100, offset: 0 }),
		enabled: Boolean(api),
	}).data?.data;
	const named = useMemo(
		() => (state ? withOrganizationNames(state, directory ?? []) : state),
		[state, directory],
	);
	return {
		api,
		state: named,
		error: read.error,
		retrying: reading,
		retry,
	};
}

/** Whether a sign-in id on this Mac belongs to this organization. */
export const isOrganizationProfile = (
	id: string,
	org: {
		organizationId: string;
		slug: string;
		descopeTenantId: string | null;
	},
) =>
	org.descopeTenantId === id ||
	org.organizationId === id ||
	org.slug === id.replace(/^org_/, "");

/** Replaces sign-in ids with organization names wherever the state lists them. */
export function withOrganizationNames(
	state: PanelState,
	directory: readonly {
		org: {
			organizationId: string;
			slug: string;
			name: string;
			descopeTenantId: string | null;
		};
	}[],
): PanelState {
	const profiles = state.setup.organizationProfiles;
	if (!profiles) return state;
	const nameOf = ({ id, name }: { id: string; name: string }) => {
		const bare = id.replace(/^org_/, "");
		const match = directory.find(({ org }) => isOrganizationProfile(id, org));
		if (match) return match.org.name;
		// A profile the CLI named itself already carries a readable name.
		if (name !== id && name !== bare) return name;
		return id.startsWith("personal_") ? "Personal" : bare;
	};
	return {
		...state,
		setup: {
			...state.setup,
			organizationProfiles: profiles.map((profile) => ({
				...profile,
				name: nameOf(profile),
			})),
		},
	};
}

export function reportSettingFailure(
	write: Promise<void> | undefined,
	title: string,
) {
	void write?.catch((error: unknown) => {
		toast.error(title, {
			description: errorMessage(
				error,
				"The desktop app did not accept the change. Try again.",
			),
		});
	});
}

export async function runPanelCommand(
	api: DesktopShellApi,
	command: PanelCommand,
): Promise<void> {
	switch (command.type) {
		case "setup":
			return api.setup(command.action, command.id);
		case "panel":
			return api.action(command.name);
		case "set":
			return api.set(command.index, command.key, command.value);
		case "open":
			return api.open(command.link);
		case "openOs":
			return api.openOs(command.path);
		case "pickAccount":
			return api.pickAccount(command.host);
		case "copy":
			return api.copy(command.text);
		case "openWork":
			return api.openWork(command.itemId);
	}
}
