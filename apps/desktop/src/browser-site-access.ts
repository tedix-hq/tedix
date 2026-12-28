import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** What a site may be allowed or refused for good. */
export const siteFeatures = [
	"camera",
	"microphone",
	"location",
	"clipboard",
] as const;
export type SiteFeature = (typeof siteFeatures)[number];
type Answers = Partial<Record<SiteFeature, boolean>>;

function readAnswers(file: string | null) {
	const sites = new Map<string, Answers>();
	if (!file) return sites;
	try {
		const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
		for (const [origin, answers] of Object.entries(saved ?? {})) {
			if (URL.parse(origin)?.origin !== origin) continue;
			const kept: Answers = {};
			for (const feature of siteFeatures)
				if (typeof answers?.[feature] === "boolean")
					kept[feature] = answers[feature];
			sites.set(origin, kept);
		}
	} catch {
		// None saved yet, or a damaged file: every site asks again.
	}
	return sites;
}

/**
 * The person's answers to the sites of one browser profile. The file lies
 * beside the profile's cookies; without one, as in a private tab, the answers
 * are gone with the session.
 */
export class SiteAccess {
	private sites: Map<string, Answers>;
	private listeners = new Set<() => void>();
	constructor(private file: string | null) {
		this.sites = readAnswers(file);
	}
	get(origin: string, feature: SiteFeature) {
		return this.sites.get(origin)?.[feature];
	}
	/** Undefined lets the site ask again. Returns false when it was not saved. */
	set(
		origin: string,
		features: readonly SiteFeature[],
		answer: boolean | undefined,
	) {
		const answers = { ...this.sites.get(origin) };
		for (const feature of features) answers[feature] = answer;
		if (siteFeatures.some((feature) => answers[feature] !== undefined))
			this.sites.set(origin, answers);
		else this.sites.delete(origin);
		try {
			this.save();
			return true;
		} catch {
			return false;
		} finally {
			this.changed();
		}
	}
	/** Goes with the cookies. Throws when the file could not be removed. */
	forgetAll() {
		this.sites.clear();
		this.changed();
		if (this.file) rmSync(this.file, { force: true });
	}
	subscribe(listener: () => void) {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}
	private changed() {
		for (const listener of this.listeners) listener();
	}
	private save() {
		if (!this.file) return;
		mkdirSync(dirname(this.file), { recursive: true });
		const part = `${this.file}.part`;
		writeFileSync(part, JSON.stringify(Object.fromEntries(this.sites)), {
			mode: 0o600,
		});
		renameSync(part, this.file);
	}
}

const profiles = new WeakMap<Electron.Session, SiteAccess>();
export function siteAccessOf(session: Electron.Session) {
	let access = profiles.get(session);
	if (!access) {
		const folder = session.isPersistent() ? session.storagePath : null;
		access = new SiteAccess(folder && join(folder, "tedix-site-access.json"));
		profiles.set(session, access);
	}
	return access;
}
