import { formatDateTime } from "@/lib/time";
import { SPANISH_DECISION_CONTROLS } from "@/shared/os-copy-es-decision-controls";
import { germanCopy } from "@/shared/os-copy-de";
import { readOsLocale as osLocale } from "@/shared/os-locale";

/** Only call for interface labels, never for source text or exact action payloads. */
export function decisionText(english: string): string {
	return osLocale().startsWith("es") &&
		Object.hasOwn(SPANISH_DECISION_CONTROLS, english)
		? SPANISH_DECISION_CONTROLS[english]!
		: english;
}

export const DECISIONS_COPY = {
	cardRevisionChips: {
		plan: ["Fewer steps", "Name owners", "Add dates"],
		email: ["Shorter", "Warmer", "More concrete"],
		text: ["Shorter", "Clearer", "More concrete"],
	},
	outboundProfile: {
		title: "What we learned from your choices",
		description:
			"Your decisions, approvals and sent emails help Tedix learn your preferences.",
		loading: "Loading your learning profile…",
		empty: "Your first decision or edit starts your profile.",
		decisions: (count: number) =>
			`Your profile includes ${count} recent ${count === 1 ? "decision" : "decisions"}.`,
		approvals: (count: number) =>
			`${count} outbound ${count === 1 ? "approval" : "approvals"}.${count > 10 ? " The latest 10 are shown below." : ""}`,
		readAccess: {
			verified:
				"Sent-mail read access verified. Import only reads Gmail; it never sends or changes mail.",
			denied:
				"Google denied sent-mail read access. Review this account's consent in Connections.",
			unknown:
				"Sent-mail read access is unverified. Import will check access without changing consent.",
		},
		examples: (count: number) =>
			count
				? `${count} sent-mail examples are saved privately for you.`
				: "Import the plain text of your last 10 sent emails to teach your voice.",
		learn: "Learn from my last 10 sent emails",
		learning: "Reading your sent emails…",
		connections: "Manage Gmail accounts in Connections",
	},
	learning: {
		preference: (sentence: string) =>
			`Got it — ${sentence.replace(/^(Prefer|Use) /, "I’ll use ")}`,
		replied: "They replied — this outcome will help rank future suggestions.",
		shorter: (subject: string) => `Got it — shorter wording for ${subject}.`,
		less: (subject: string) => `Got it — less like this for ${subject}.`,
		later: (subject: string) =>
			`Got it — ${subject} can wait. I'll adjust what comes next.`,
		noted: (subject: string) =>
			`Got it — I'll use this signal for the next ${subject} suggestion.`,
		undo: "Undo learning",
		undone: "Learning corrected. Your decision is unchanged.",
		failed: "Couldn't correct that learning. Try again.",
		why: "Why this?",
		signals: "How this was ranked",
		evidence: "Supporting records",
		initial: "I’ll learn from your next choice.",
		lessons: "Lessons used",
	},
	feedDeckVisual: {
		agentSession: "Coding assistant",
		projectProposer: (name: string, project?: string) =>
			`${name} (for ${project ?? "this project"})`,
		publishHomeCta: "Publish the updated home page CTA?",
		more: "More",
		less: "Less",
		source: "Open source",
		linkedPage: "linked page",
		workspaceDocument: "Open workspace document",
		document: "Open document",
		workRecord: "Open Work record",
		openSite: (site: string) => `Open ${site}`,
		context: "What to know",
		choices: "What each choice does",
		learning: "Learning your preferences",
		clear: "All clear",
		nothingWaiting: "Nothing waiting for you",
		decisionHistory: "See what you decided",
		shortcutList: [
			["Y", "Approve"],
			["N", "Decline"],
			["E", "Change…"],
			["L", "Not now"],
			["D", "Decide for me"],
			["→ or J", "Next card"],
			["← or K", "Previous card"],
			["I", "Context"],
			["?", "Keyboard shortcuts"],
			["Esc", "Close"],
		],
		shortcutsTitle: "Keyboard shortcuts",
		shortcutHint: ["Press", "for shortcuts"],
		thisMorning: "This morning",
		thisAfternoon: "This afternoon",
		thisEvening: "This evening",
		earlier: "Earlier",
		doneToday: (count: number) => `${count} decided today`,
	},
	decisionDeck: {
		approvalActor: "your agent",
		approvalSummary: (source: string) =>
			`Let ${source} run the requested action. Review the exact operation and target in Details before approving.`,
		testLoginSummary: (source: string) =>
			`Let ${source} sign in a made-up test user to check the reported fix. The test link stays with the agent; no email is sent.`,
		explicitApproval:
			"This action needs your explicit approval. It cannot be delegated.",
		filters: "Find a decision",
		noMatches: "No decisions match these filters",
		workOverview: "Open Work overview",
		weeklyTitle: "What I learned about you this week",
		weeklyScope:
			"Your recent recorded choices, with links to check them. Corrections reset unchanged approvals.",
		learnedApprovals: (count: number) => `${count} unchanged approvals`,
		readReceipt: "Read receipt",
		workViews: "Work views",
		deck: "Decisions",
		feed: "Activity",
		loadingApp: "Loading your Work app…",
		appUnavailable: "Your Work app could not be loaded.",
		installApp:
			"Choose a Decisions and Activity app in your workspace to start here.",
		openWorkspaces: "Open workspaces",
		retry: "Try again",
		title: "One decision at a time",
		intro: "Make a few choices, then get back to your day.",
		shortcuts:
			"N Decline · Y Approve · ←/→ Previous or next · E Change… · L Not now · D Decide for me · ? Why am I seeing this",
		left: (count: number) => `${count} left`,
		position: (current: number, total: number) => `${current} of ${total}`,
		today: (done: number, goal: number) => `${done}/${goal} today`,
		clear: "All clear",
		nextBatch: (time: string) => `Next cards at ${time}`,
		dailyGoal: (done: number, goal: number) => `${done}/${goal} daily goal`,
		streak: (days: number) => `${days} day streak`,
		nobodyOn: "Nobody is carrying this yet — choose who takes the next step.",
		revalidate:
			"This deadline has passed. Check the source before asking for a fresh decision.",
		expires: (minutes: number) =>
			minutes <= 0
				? "Expired — check the source before deciding"
				: minutes <= 90
					? `Expires in ${minutes} min`
					: minutes <= 48 * 60
						? `Expires in ${Math.round(minutes / 60)} h`
						: `Expires ${formatDateTime(new Date(Date.now() + minutes * 60_000), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`,
		metrics: {
			title: "Decision attention",
			loaded: "Recent recorded activity for you. Totals may be incomplete.",
			time: "Time to decide",
			delegation: "Decide for me",
			cards: "Cards today",
			visits: "Return visits today",
			corrections: "Corrections",
			unavailable: "Decision attention could not be loaded.",
			byClassTitle: "Decided without details, by card type",
			byClassValue: (share: string, decisions: string) =>
				`${share} of ${decisions}`,
			byClassHint:
				"Below 80% means that card type needs a clearer summary, not more details.",
		},
		cardKinds: {
			outbound: "Approve email",
			proposal: "Next step",
			question: "Request",
			approval: "Your approval",
			decision: "Request",
			adr: "Architecture decision",
		} as Record<string, string>,
		kinds: {
			all: "All kinds",
			send: "Send",
			decide: "Decide",
			approve_draft: "Approve draft",
			answer: "Answer",
			consent: "Consent",
			drafted_not_sent: "Drafted, not sent",
		} as Record<string, string>,
		ask: {
			overdue: "Overdue",
			handled: "Handled",
			expired: "Expired",
			overdueSince: (when: string) => `Overdue since ${when}`,
			due: (when: string) => `Due ${when}`,
			expires: (when: string) => `Expires ${when}`,
			draftedNotSent: "Drafted, not sent",
		},
		notUseful: {
			button: "This card is not useful…",
			prompt: "Why is this card not useful?",
			reasons: {
				already_decided: "Already decided",
				expired: "Expired",
				agent_could_do: "Agent could do this",
				duplicate: "Duplicate",
				not_for_me: "Not for me",
			},
			done: "Removed. Decisions will learn from this.",
			rule: (sentence: string) => `From now on: ${sentence}`,
			undo: "Undo",
		},
		outcome: {
			get notNeeded() {
				return germanCopy("Not needed", "Nicht nötig");
			},
			notNeededLine: (reason: string, time?: string) =>
				`${germanCopy("You said not needed", "Du hast „Nicht nötig“ gewählt")} — ${reason}${time ? ` · ${time}` : ""}`,
			get withdrawn() {
				return germanCopy("Withdrawn", "Zurückgezogen");
			},
			get withdrawnLine() {
				return germanCopy(
					"Withdrawn by the agent that asked. No answer was needed.",
					"Der anfragende Agent hat die Anfrage zurückgezogen. Eine Antwort war nicht nötig.",
				);
			},
			get answered() {
				return germanCopy("Answered", "Beantwortet");
			},
			get answeredLine() {
				return germanCopy("Answer saved", "Antwort gespeichert");
			},
			get declined() {
				return germanCopy("Declined", "Abgelehnt");
			},
			answeredBy: (name: string) => `${germanCopy("By", "Von")} ${name}`,
			get unknownResponder() {
				return germanCopy("Unknown responder", "Antwortende Person unbekannt");
			},
			get expired() {
				return germanCopy("Expired", "Abgelaufen");
			},
			get expiredLine() {
				return germanCopy(
					"Expired without an answer",
					"Ohne Antwort abgelaufen",
				);
			},
			reasons: {
				get already_decided() {
					return germanCopy("already decided", "bereits entschieden");
				},
				get expired() {
					return germanCopy("no longer current", "nicht mehr aktuell");
				},
				get agent_could_do() {
					return germanCopy(
						"an agent can do this",
						"ein Agent kann das übernehmen",
					);
				},
				get duplicate() {
					return germanCopy("duplicate", "doppelt");
				},
				get not_for_me() {
					return germanCopy("not for me", "nicht für mich");
				},
			},
		},
		pipeline: {
			lastCleaned: (time: string) => `Last cleaned ${time}`,
			neverCleaned: "Not cleaned yet",
			stale: (hours: number) =>
				`Decisions cleanup has not run for over ${hours} h. Expired and duplicate cards may still show.`,
			rules: "Learned rules",
			remove: "Remove",
			removeRule: (sentence: string) => `Remove rule: ${sentence}`,
			confirmTitle: "Remove this learned rule?",
			confirmDescription: (sentence: string) =>
				`“${sentence}” will stop shaping your cards. This can't be undone.`,
			removing: "Removing…",
			cancel: "Cancel",
			loadFailed: "Cleanup status couldn't be loaded",
			metrics: (cards: number, notUseful: string) =>
				`${cards} cards at 08:30 · ${notUseful} not useful`,
		},
		curationInbox: {
			title: "Cards your curator ranks",
			empty: "No open cards are waiting in your curation inbox.",
			rankedLower: "Ranked lower",
			incomplete: "Showing the first cards only.",
			loading: "Loading your curation inbox",
			error: "Your curation inbox could not be loaded.",
			retry: "Try again",
		},
		projects: {
			Examples: "Examples",
			Unfiled: "Unfiled",
			Organization: "Organization",
		},
		projectUnavailable: "Project unavailable",
	},
	approvalCard: {
		selectedTedi: "the selected tedi",
		thisTedi: "This tedi",
		delegationRequest: (tedi: string) =>
			`Sends a request to ${tedi} on your behalf.`,
		reservedActions: {
			legal: "commit to a legal agreement",
			money: "move or commit money",
			external_message: "message people outside your organization",
			public_publish: "publish something publicly",
			credentials: "use sign-in details or secrets",
			access_control: "change who can access what",
			delete_data: "delete data",
			production_settings: "change live sign-in settings",
		} as Record<string, string>,
		reservedReason: (actions: string) =>
			`It needs your approval because it may ${actions}.`,
		askedForApproval: "You asked to approve this kind of work yourself.",
		heldByOperator: "You asked to approve this before it starts.",
		riskReason: (risk: string) =>
			risk === "unknown"
				? "Tedix could not rate its risk, so a person decides."
				: `Tedix rated it ${risk} risk, so a person decides.`,
		notTrusted: (tedi: string) =>
			`${tedi} is not yet trusted with this kind of work on its own.`,
		/** One plain sentence per hold code the kernel can return. */
		holds: {
			orgPolicyDeny:
				"Your organization's rules say a person must approve this kind of work.",
			tediPolicyDeny: (tedi: string) =>
				`${tedi} is set to ask a person before this kind of work starts.`,
			sessionPolicyDeny:
				"This chat is set to ask before this kind of work starts.",
			workstationCold: (tedi: string) =>
				`Approve to start ${tedi}'s workstation and begin the work.`,
			workstationWarming: (tedi: string) =>
				`${tedi}'s workstation is still setting up; approving sends the work as soon as it is ready.`,
			targetInactive: (tedi: string) =>
				`${tedi} is paused and needs a go-ahead to wake up for this.`,
			targetAsksFirst: (tedi: string) =>
				`${tedi} is set to ask before it acts.`,
			noGrants: (tedi: string) =>
				`${tedi} has not been given access to any tools yet.`,
			speakerNoAuthority:
				"The person who asked cannot start work for a tedi on their own.",
			highRisk: "Tedix rated this high risk, so a person decides.",
			noWorkstation: (tedi: string) =>
				`${tedi} has no workstation or coding environment connected, so it cannot do this.`,
			atCapacity: (tedi: string) =>
				`${tedi} is at its limit of running tasks; this starts when one finishes.`,
		},
		policyReason:
			"Your organization's rules say a person must approve this before it starts.",
		policyDetails: "Policy details",
	},
} as const;
