export type InstallOptions = {
	apiUrl: string;
	organizationId: string;
	workerId: string;
	slug: string;
	apply: boolean;
	reviewed: boolean;
	reviewReason: string;
	googleProvider?: string;
	googleCalendars: number;
	outlookProvider?: string;
	outlookCalendars: number;
};
const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USAGE =
	"bun scripts/skills/install-calendar-coordinator.ts --api-url https://api.tedix.dev --organization UUID --worker UUID --google-provider ID --google-calendars N [--outlook-provider ID --outlook-calendars N] [--apply --reviewed --review-reason TEXT]";
export function parseOptions(argv: string[]): InstallOptions {
	const values = new Map<string, string>();
	const switches = new Set<string>();
	const allowed = new Set([
		"--api-url",
		"--organization",
		"--worker",
		"--slug",
		"--google-provider",
		"--google-calendars",
		"--outlook-provider",
		"--outlook-calendars",
		"--review-reason",
	]);
	for (let index = 0; index < argv.length; index++) {
		const name = argv[index]!;
		if (values.has(name) || switches.has(name))
			throw new Error(`Duplicate argument: ${name}`);
		if (name === "--apply" || name === "--reviewed") switches.add(name);
		else {
			if (!allowed.has(name))
				throw new Error(`Unknown argument: ${name}. ${USAGE}`);
			const value = argv[++index];
			if (!value || value.startsWith("--"))
				throw new Error(`Missing value for ${name}`);
			values.set(name, value);
		}
	}
	const required = (key: string) => {
		const value = values.get(key);
		if (!value) throw new Error(`Required: ${key}. ${USAGE}`);
		return value;
	};
	const api = new URL(required("--api-url"));
	if (
		api.protocol !== "https:" ||
		api.username ||
		api.password ||
		api.search ||
		api.hash ||
		api.pathname !== "/"
	)
		throw new Error(
			"API URL must be an explicit HTTPS origin without credentials, query or path",
		);
	const organizationId = required("--organization");
	const workerId = required("--worker");
	if (!UUID.test(organizationId) || !UUID.test(workerId))
		throw new Error("Organization and worker must be UUIDs");
	const count = (key: string) => {
		const value = values.get(key) ?? "0";
		if (!/^\d+$/.test(value) || Number(value) > 20)
			throw new Error(`${key} must be an integer from 0 to 20`);
		return Number(value);
	};
	const googleCalendars = count("--google-calendars");
	const outlookCalendars = count("--outlook-calendars");
	const googleProvider = values.get("--google-provider");
	const outlookProvider = values.get("--outlook-provider");
	if (
		Boolean(googleProvider) !== Boolean(googleCalendars) ||
		Boolean(outlookProvider) !== Boolean(outlookCalendars)
	)
		throw new Error(
			"Each provider needs its calendar count, and each nonzero count needs its provider ID",
		);
	if (
		googleCalendars + outlookCalendars < 2 ||
		googleCalendars + outlookCalendars > 20
	)
		throw new Error("Select between 2 and 20 calendar slots");
	if (googleProvider && googleProvider === outlookProvider)
		throw new Error("Google and Outlook must use distinct provider IDs");
	for (const provider of [googleProvider, outlookProvider])
		if (provider && (provider.length > 160 || !provider.trim()))
			throw new Error(
				"Provider ID must be nonempty and at most 160 characters",
			);
	const slug =
		values.get("--slug") ?? `calendar-coordinator-${workerId.toLowerCase()}`;
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 64)
		throw new Error(
			"Skill slug must be canonical lowercase text of at most 64 characters",
		);
	const apply = switches.has("--apply");
	const reviewed = switches.has("--reviewed");
	const reviewReason = values.get("--review-reason")?.trim() ?? "";
	if (
		apply &&
		(!reviewed || reviewReason.length < 10 || reviewReason.length > 500)
	)
		throw new Error(
			"Apply requires --reviewed and a review reason of 10 to 500 characters",
		);
	return {
		apiUrl: api.origin,
		organizationId,
		workerId,
		slug,
		apply,
		reviewed,
		reviewReason,
		googleProvider,
		googleCalendars,
		outlookProvider,
		outlookCalendars,
	};
}
