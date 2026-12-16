import { formatDateTime } from "@/lib/time";
import type { WorkItemKind } from "@tedix/api-contract/schemas/work-item-fields";
import { ATTENTION_COPY } from "@tedix/api-contract/utils/attention-copy";
import { readOsLocale as osLocale } from "@/shared/os-locale";
import {
	SPANISH_FEED_DECK_COPY,
	SPANISH_DECISION_CONTROLS,
} from "@/shared/os-copy-es";

/** Only call for interface labels, never for source text or exact action payloads. */
export function decisionText(english: string): string {
	return osLocale().startsWith("es")
		? (SPANISH_DECISION_CONTROLS[english] ?? english)
		: english;
}

export function navigationDescription(
	id: keyof typeof SPANISH_FEED_DECK_COPY.navigationDescriptions,
	english: string,
): string {
	return osLocale().startsWith("es")
		? SPANISH_FEED_DECK_COPY.navigationDescriptions[id]
		: english;
}

/** Generic OS wording. Names and tenant-specific content come from records. */
const ENGLISH_COPY = {
	cardRevisionChips: {
		plan: ["Fewer steps", "Name owners", "Add dates"],
		email: ["Shorter", "Warmer", "More concrete"],
		text: ["Shorter", "Clearer", "More concrete"],
	},
	navigation: {
		home: "Home",
		inbox: "Inbox",
		work: "Work",
		chat: "Chat",
		workspaces: "Workspaces",
		outputs: "Files",
		team: "Team",
		skills: "Skills",
		gateways: "Apps",
		connections: "Connections",
		computers: "Computers",
		sites: "Sites",
		brain: "Brain",
		blueprints: "Templates",
		widget: "Website chat",
		audit: "Activity log",
		compute: "Usage & billing",
		install: "Set up this computer",
		settings: "Settings",
		usage: "Usage",
		billing: "Billing",
		personalSettings: "Personal settings",
		signOut: "Sign out",
	},
	navigationGroups: {
		work: "Your work",
		team: "Team",
		connect: "Connect",
		manage: "Manage",
	},
	routePending: {
		loading: "Loading Tedix OS…",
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
	sampleData: {
		label: "Sample data",
		description:
			"Fictional company for trials and demos. Sending and scheduling are switched off.",
	},
	workHome: {
		feed: "Activity",
		deck: "Decisions",
		decide: "Decide",
		views: "Work",
		moreViews: "More views",
		more: "More",
		apps: "Apps",
		back: "Back to Activity",
		loading: "Loading your Work apps…",
		unavailable: "Your Work apps could not be loaded.",
		missing: "This app is not available in your workspaces.",
		workspaces: "Open workspaces",
		retry: "Retry",
		partial: "Some workspace apps could not be loaded.",
		moreApps: "All workspace apps",
		now: "Now",
		needsToday: (n: number) =>
			`${n} ${n === 1 ? "choice here needs" : "choices here need"} you today`,
		working: (names: string) => `Working now: ${names}`,
		noSessions: "No sessions reporting work",
		activityUnavailable: "Current activity is unavailable",
		nextDeadline: "Next known deadline",
		noDeadline: "No upcoming deadline in these updates",
		countUnavailable: "Count unavailable",
		loadedCount: "Choices in Decisions now; more may be waiting",
		approvalAskers: {
			user: "A teammate",
			tedi: "A tedi",
			external_agent: "An agent",
			team: "A team",
			system: "Tedix",
		} as Record<string, string>,
		openWork: "Open Work record",
		approvalLabels: {
			what: "What",
			whyNow: "Why now",
			ifApproved: "If you approve",
			ifRejected: "If you reject",
			suggests: "Tedix suggests",
		},
		approvalTechnicalDetails: "Technical details",
		decisionReason: "Your reason (required)",
		reasonWhy:
			"It is saved with your decision, so the requester and anyone who checks this approval later can see why.",
		reasonRequired: "Write a short reason for this decision.",
		approve: "Approve",
		reject: "Reject",
		approvalConfirmation: "Approve with the reason you wrote?",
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
			button: "Not useful",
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
			notNeeded: "Not needed",
			notNeededLine: (reason: string, time?: string) =>
				`You said not needed — ${reason}${time ? ` · ${time}` : ""}`,
			withdrawn: "Withdrawn",
			withdrawnLine: "Withdrawn by the agent that asked. No answer was needed.",
			answered: "Answered",
			answeredLine: "Answer saved",
			expired: "Expired",
			expiredLine: "Expired without an answer",
			reasons: {
				already_decided: "already decided",
				expired: "no longer current",
				agent_could_do: "an agent can do this",
				duplicate: "duplicate",
				not_for_me: "not for me",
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
			retry: "Retry",
		},
		projects: {
			Examples: "Examples",
			Unfiled: "Unfiled",
			Organization: "Organization",
		},
		projectUnavailable: "Project unavailable",
	},
	slideFontFamilies: [
		["Inter", "Inter, sans-serif"],
		["Space Grotesk", "Space Grotesk, sans-serif"],
		["DM Sans", "DM Sans, sans-serif"],
		["IBM Plex Sans", "IBM Plex Sans, sans-serif"],
		["Manrope", "Manrope, sans-serif"],
		["Playfair Display", "Playfair Display, serif"],
		["Merriweather", "Merriweather, serif"],
		["JetBrains Mono", "JetBrains Mono, monospace"],
	],
	chatComposerPlaceholder: {
		newConversation: "Ask a question or hand off a task…",
		followUp: "Ask a follow-up…",
	},
	/** Shown three at a time; each new chat shows the next three. */
	chatStarterPrompts: [
		{
			kind: "doc",
			title: "Write a doc",
			detail: "A weekly update with three short sections.",
			prompt: "Create a doc titled Weekly update with three short sections.",
		},
		{
			kind: "sheet",
			title: "Track tasks in a sheet",
			detail: "Open tasks with owners and due dates.",
			prompt: "Make a sheet that tracks open tasks, owners and due dates.",
		},
		{
			kind: "recap",
			title: "What changed this week",
			detail: "A recap and what to decide next.",
			prompt: "Summarize what changed this week and what I should decide next.",
		},
		{
			kind: "doc",
			title: "Draft meeting notes",
			detail: "Agenda, decisions and next steps.",
			prompt:
				"Create a doc for meeting notes with agenda, decisions and next steps.",
		},
		{
			kind: "sheet",
			title: "Plan a project",
			detail: "Steps, owners and dates in a sheet.",
			prompt: "Make a sheet with a project plan: steps, owners and dates.",
		},
		{
			kind: "question",
			title: "What is waiting on me",
			detail: "Open tasks and approvals, in order.",
			prompt: "What is waiting on me right now, and what should I do first?",
		},
		{
			kind: "deck",
			title: "Build a short deck",
			detail: "Five slides that explain a plan.",
			prompt:
				"Create a five-slide deck that explains our plan for next quarter.",
		},
		{
			kind: "sheet",
			title: "Compare options",
			detail: "Pros, cons and costs side by side.",
			prompt:
				"Make a sheet that compares our options with pros, cons and costs.",
		},
		{
			kind: "question",
			title: "Show what you can do",
			detail: "Five example tasks to try here.",
			prompt:
				"What can you help me with here? Give me five examples I can try.",
		},
	],
	portfolio: {
		defaults: [
			{ key: "projects", label: "Projects" },
			{ key: "programs", label: "Programs" },
			{ key: "prospects", label: "Prospects" },
			{ key: "applications", label: "Applications" },
			{ key: "communities", label: "Communities" },
			{ key: "other", label: "Other" },
		],
	},
	workspace: {
		allWorkspaces: "All workspaces",
		overview: "Overview",
	},
	/** What archiving or permanently deleting a workspace does, in plain words. */
	workspaceLifecycle: {
		archiveStops: [
			"It's hidden from Workspaces.",
			"Its share and invite links stop working, and its apps stop running.",
		],
		archiveKeeps: ["Its documents, apps, files and chats, with their history."],
		deleteRemoves: [
			"The workspace, its member list and its invite links",
			"Its apps, with every saved version",
			"Its documents, sheets and slides, with every saved version",
			"Its uploaded files and its links to connected accounts, skills and Work projects",
		],
		deleteKeeps: [
			"Chats. They stay in your chat history.",
			"The skills, schedules and Work projects themselves",
			"Run history and the activity log",
		],
	},
	notebookSubjects: ["Answers", "Git", "Deploys", "Work", "Agents"],
	weekdays: [
		"Sunday",
		"Monday",
		"Tuesday",
		"Wednesday",
		"Thursday",
		"Friday",
		"Saturday",
	],
	chatFormats: ["Document", "Spreadsheet", "Presentation"],
	work: {
		objective: "Goal",
		objectives: "Goals",
		status: "Status",
		owner: "Owner",
		searchTitle: "Title contains",
		searchTitlePlaceholder: "Search by title",
		noMatch: "No Work Items match",
		unassigned: ATTENTION_COPY.unassigned,
		ownerUnavailable: "Owner name unavailable",
		proposed: "Proposed",
		dispositions: {
			proposed: "Proposed",
			accepted: "Accepted",
			completed: "Completed",
			cancelled: "Cancelled",
		},
		needsAcceptance: (name: string) =>
			`Not started yet · ${name} needs to accept this`,
		accept: "Accept",
		accepting: "Accepting…",
		acceptError: "Could not accept this task. Please try again.",
		complete: "Mark complete",
		completeTitle: "Mark this task complete?",
		completeDescription: "The task will move out of open work.",
		completing: "Marking complete…",
		ready: ATTENTION_COPY.readyToPickUp,
		inProgress: "In progress: an agent is working on it now. No action needed.",
		waitingNextStep: "Waiting for the next step",
		needsExecutor: "Choose who should do this task",
		queuedForRunner: "Queued for a computer",
		needsApproval: "Accepted · waiting for approval before it can run",
		openApprovals: "Open approvals",
		atAGlance: "At a glance",
		relations: {
			title: "Related tasks",
			parent: "Part of",
			subTasks: "Sub-tasks",
			blockers: "Waiting for",
			loadFailed: "Related tasks could not be loaded",
			related: "Related to",
			removeLink: "Remove",
			parentPicker: "Part of task",
			setParent: "Set parent",
			clearParent: "Clear parent",
			linkKind: "Kind of link",
			linkPicker: "Linked task",
			requiresVerification: "Check the result before continuing",
			addLink: "Add link",
		},
		due: "Due",
		noDue: "No due date",
		nextStep: "Next step",
		noNextStep: "No steps left on the checklist",
		reminders: "Reminders",
		noReminders: "No reminders",
		reminder: "Reminder",
		project: "Project",
		noProject: "No project",
		description: "What needs to happen",
		activity: "Updates",
		activityDescription: "Progress and questions from people and tedis.",
		emptyActivity: "No updates yet.",
		technicalDetails: "Technical details",
		copyLink: "Copy link",
		checklistError: "Could not save this checkbox. Please try again.",
		checked: (task: string) => `Completed: ${task}`,
		unchecked: (task: string) => `Reopened: ${task}`,
		nothingProduced: "Nothing produced yet",
		kinds: {
			coding: "Software change",
			research: "Research task",
			operations: "Operations task",
			communication: "Conversation and follow-up",
			outbound: "Outreach and follow-up",
			browser: "Web task",
			design: "Design task",
			document: "Document to prepare",
			finance: "Finance task",
			incident: "Problem to resolve",
			legal: "Legal task",
			stewardship: "Care and maintenance",
			other: "Task",
		} satisfies Record<WorkItemKind, string>,
	},
	approvalCard: {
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
				"This conversation is set to ask before this kind of work starts.",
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
	feed: {
		evidencePreview: "Supporting record preview",
		actors: {
			user: "Person",
			tedi: "Tedi",
			external_agent: "Project team",
			codex: "Codex",
			devin: "Devin",
			"claude-code": "Claude",
			system: "Tedix",
		},
		workEvents: {
			"work.created": "was proposed",
			"work.accepted": "was accepted",
			"work.completed": "was completed",
			"work.cancelled": "was cancelled",
			"work.specification_updated": "was updated",
			"attempt.started": "started",
			"attempt.expired": "needs another run",
			"attempt.failed": "needs another look",
		},
		outcomes: {
			succeeded: "the work finished",
			landed_unverified: "landed, not verified",
			waiting_on_user: "waiting on a person",
			failed: "needs another look",
			expired: "paused before finishing",
			cancelled: "was stopped",
		},
		workUpdated: "was updated",
		codes: {
			partial_result: "partly done",
			reported_partial: "partly done",
			needs_follow_up: "needs follow-up",
			delegation_failed: "didn't finish",
			stopped_without_output: "stopped before producing anything",
			completed_without_proof: "finished without proof",
			dispatch_timeout: "didn't start in time",
			dispatch_never_landed: "never started",
			delegation_cancelled: "was cancelled",
			context_ceiling: "ran out of room",
			step_ceiling: "ran out of steps",
			budget_exhausted: "ran out of budget",
			provider_error: "hit a model error",
			early_stop: "stopped early",
		} as Record<string, string>,
		partlyDone: (title: string) => `Finished part of “${title}”.`,
		didntFinish: "Didn't finish",
		delegationOutcomes: {
			completed: "finished",
			failed: "didn't finish",
			canceled: "stopped",
		} as Record<string, string>,
		title: "Your activity",
		subtitle: "What matters now, with the record behind it.",
		filters: {
			all: "All",
			attention: "Needs you",
			office: "Replies",
			history: "Done",
			stalled: "Stalled",
			queue: "In progress",
		},
		timeline: {
			who: {
				all: "All",
				people: "People",
				tedis: "Tedis",
				apps: "Apps",
				shipped: "Shipped",
			},
			whoGroup: "Show activity from",
			whoRegion: (who: string) => `${who} activity`,
			forYou: "Activity for you",
			today: "Today",
			yesterday: "Yesterday",
			groupSummary: (actor: string, count: number) =>
				`${actor} posted ${count} similar updates`,
			groupLabel: (count: number, actor: string) =>
				`${count} updates from ${actor}`,
			showAll: (count: number) => `Show all ${count}`,
			showAllActivity: "Show all activity",
			taskSteps: (actor: string, earlier: number) =>
				`${actor} · ${earlier} earlier ${earlier === 1 ? "step" : "steps"} on this task today`,
			finished: "Finished work",
			stalled: "Stalled work",
			noFinished: "No finished work matches these filters.",
			noStalled: "No stalled work matches these filters.",
			stalledCauses: {
				expired: {
					label: "Paused",
					why: "The run stopped reporting before it delivered a result.",
				},
				failed: {
					label: "Didn't finish",
					why: "The run ended with a failure.",
				},
				partial: {
					label: "Partly done",
					why: "The run delivered part of the work and left the rest.",
				},
				cancelled: {
					label: "Stopped",
					why: "The run was cancelled before it finished.",
				},
				blocked: {
					label: "Blocked",
					why: "Something is blocking this Work.",
				},
				other: { label: "Stalled", why: "" },
			},
			stalledList: "Stalled work, one row per cause",
			stalledRow: (target: string, label: string, times: number) =>
				`${target}: ${label}${times > 1 ? `, ${times} times` : ""}`,
			stalledTimes: (times: number) => `${times} times`,
			stalledLastReport: (report: string) => `Last report: ${report}`,
			stalledOpenWork: "Open Work Item",
			stalledOpenSource: "Open",
			stalledShow: (count: number) => `Show all ${count} records`,
			stalledHide: "Hide the records",
			region: "Activity",
			opening: "Opening your activity…",
			preferences: "Activity preferences",
			lowerPriority: (count: number) =>
				`${count} lower-priority ${count === 1 ? "update" : "updates"}`,
			lowerPriorityHide: "Hide lower-priority updates",
			handled: (count: number) => `${count} finished without you`,
			earlier: "Load earlier activity",
			saved: "Saved. Activity will learn from this.",
			saveFailed: "Could not save your choice. Try again.",
			preferencesFailed: "Could not save your Activity preferences. Try again.",
			lessonSaved: "Lesson saved. This class of delegation will ask next time.",
			correctionSaved: "Correction saved.",
			correctionFailed: "Could not save your correction.",
			workCreated: "Work created.",
			workFailed: "Could not create Work.",
			sinceLooked: (sentence: string) => `Since you looked: ${sentence}`,
			nothingSinceLooked: "No new activity since you last looked.",
			status: {
				finished: "Finished",
				unfinished: "Didn't finish",
				partial: "Partly done",
				paused: "Paused",
				stopped: "Stopped",
				needsLook: "Needs you",
				needsYou: "Needs you",
			},
			more: "More",
			less: "Less",
			nothingNew: "Nothing new needs your attention.",
			empty: "No activity yet.",
			noMatch: "No activity matches these filters.",
			hint: "j / k move · o open · p pin · h hide · n not important. People, Tedis, Apps and Shipped show the full timeline.",
		},
		greeting: (hour: number, name: string) =>
			`${hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening"}, ${name}`,
		decisionsWaiting: (count: string) =>
			`${count} decisions waiting → Decisions`,
		deckClear: "All decided →",
		options: "Activity options",
		details: "Details",
		whileYouSlept: "While you slept",
		forProject: (name: string, project: string) => `${name} for ${project}`,
		more: "More like this",
		why: "Why?",
		mute: "Not for me",
		comment: "Comment",
		work: "Turn into Work",
		source: "Open record",
		deck: "Open Decisions",
		new: "New since you looked",
		due: "Time matters",
		digest: (n: number) => `${n} smaller ${n === 1 ? "update" : "updates"}`,
		showLess: "Show less",
		digestHint: "Grouped to protect your attention. Open when you have time.",
		workExplanation: "Recorded in the linked Work history.",
		resultExplanation: "The linked run records this outcome.",
		correctionExplanation:
			"Your correction is recorded for reflection into personal lessons.",
		loading: "Loading your activity…",
		empty: "Nothing here needs your attention right now.",
		nothingWaiting: "Nothing is waiting for you.",
		partial: "Some sources could not be read. Retry to see the full picture.",
		retry: "Retry",
		loadMore: "Earlier activity",
		end: "You reached the end of the available activity.",
		quiet: "Quiet hours · routine updates are grouped below.",
		saved: "Saved for you",
		correctionSaved: "Correction recorded for personal learning",
		failed: "Could not save. Please try again.",
		correction: "What should Tedix learn from this?",
		save: "Save correction",
		cancel: "Cancel",
		reset: "Reset Activity preferences",
		markSeen: "Mark these updates seen",
		allProjects: "Your projects",
		project: "Filter projects",
		recommendation: "Recommendation",
		waiting: "Cost of waiting",
		lessons: "Lessons behind this",
		whyRank:
			"Rank considers importance, action needed, deadlines, changes since your last visit and your preferences. Time breaks ties.",
		learningHint:
			"Corrections become personal lessons through reflection. A reaction never authorizes an action.",
		workCreated: "Proposed Work created",
		kinds: {
			work: "Work",
			result: "Result",
			approval: "Approval",
			decision: "Decision",
			correction: "Correction",
			signal: "Signal",
		},
	},
} as const;

/** Resolve at render time so loading or changing personal preferences updates copy. */
export const OS_COPY = {
	...ENGLISH_COPY,
	get work() {
		return osLocale().startsWith("es")
			? { ...ENGLISH_COPY.work, ...SPANISH_FEED_DECK_COPY.work }
			: ENGLISH_COPY.work;
	},
	get navigation() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.navigation
			: ENGLISH_COPY.navigation;
	},
	get navigationGroups() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.navigationGroups
			: ENGLISH_COPY.navigationGroups;
	},
	get workHome() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.workHome
			: ENGLISH_COPY.workHome;
	},
	get feedDeckVisual() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.feedDeckVisual
			: ENGLISH_COPY.feedDeckVisual;
	},
	get decisionDeck() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.decisionDeck
			: ENGLISH_COPY.decisionDeck;
	},
	get learning() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.learning
			: ENGLISH_COPY.learning;
	},
	get workspace() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.workspace
			: ENGLISH_COPY.workspace;
	},
	get feed() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.feed
			: ENGLISH_COPY.feed;
	},
};
