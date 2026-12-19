export interface TediWorkspaceIdentity {
	displayName?: string | null;
	name: string;
	slug: string;
	personality?: string | null;
	avatar?: string | null;
	timezone?: string | null;
	language?: string | null;
	channels?: Record<string, unknown> | null;
}

interface TemplateView {
	name: string;
	slug: string;
	language: string;
	timezone: string;
	avatar: string | null;
	personality: string | null;
	personalityIsMarkdown: boolean;
	personalityIsPlain: boolean;
	activeChannels: string[];
	hasActiveChannels: boolean;
}

export function buildTemplateView(tedi: TediWorkspaceIdentity): TemplateView {
	const name = tedi.displayName ?? tedi.name;
	const personality = tedi.personality || null;

	const channels = (tedi.channels ?? null) as Record<
		string,
		{ enabled?: boolean }
	> | null;
	const activeChannels = channels
		? Object.entries(channels)
				.filter(([, config]) => config?.enabled)
				.map(([ch]) => ch)
		: [];

	return {
		name,
		slug: tedi.slug,
		language: tedi.language ?? "en",
		timezone: tedi.timezone ?? "UTC",
		avatar: tedi.avatar || null,
		personality,
		personalityIsMarkdown: !!personality && personality.startsWith("#"),
		personalityIsPlain: !!personality && !personality.startsWith("#"),
		activeChannels,
		hasActiveChannels: activeChannels.length > 0,
	};
}
