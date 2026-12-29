import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, Page, Response } from "playwright";
import {
	isReadBatch,
	refuseReadBatch,
} from "../../../../scripts/lib/single-reads";
import * as z from "zod";
import type { AgentBrowserGateway } from "../../src/auth/agent-browser-gateway";
import { plainWorkText } from "../../src/lib/work-detail";
import { readGateway } from "./gateway";
import { checkSignedInLink, onlyReads } from "./open-link";

const answerSchema = z.object({
	requestId: z.string(),
	/** The question's own text, to tell which later "No" takes an approval back. */
	question: z.string(),
	body: z.string(),
	choice: z.string().nullish(),
	respondedAt: z.string(),
	/** Whether an active owner or admin of the organization gave the answer. */
	byAdmin: z.boolean(),
});
type SavedAnswer = z.infer<typeof answerSchema>;

const workId = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8}";
// The whole sentence has to match, so "read-only, except ..." approves nothing.
const approval = new RegExp(
	`^(?:yes[.,]\\s+)?(?:for this check only,\\s+)?the (?:CTO )?test account may open Work pages?\\s+((?:${workId})(?:(?:,\\s*(?:and\\s+)?|\\s+and\\s+)(?:${workId}))*),?\\s+read-only(?:\\.|$)`,
	"i",
);
const aboutWorkPages = (text: string) =>
	/\btest account\b/i.test(text) && /\bWork pages?\b/i.test(text);

/**
 * The Work pages that the newest saved answer about them approves. A later
 * answer replaces an earlier one, also when it approves less or nothing.
 */
export function approvedWorkIds(answers: SavedAnswer[]) {
	const [latest] = answers
		.filter(
			({ body, question, choice }) =>
				aboutWorkPages(body) ||
				(choice === "reject" && aboutWorkPages(question)),
		)
		.sort((a, b) => Date.parse(b.respondedAt) - Date.parse(a.respondedAt));
	const ids =
		latest?.byAdmin && latest.choice === "approve"
			? latest.body.trim().match(approval)?.[1]
			: undefined;
	if (!ids)
		throw new Error(
			'No saved decision on this Check approves Work pages. An owner or admin has to approve a request on the Check with the answer "The test account may open Work pages <IDs>, read-only."',
		);
	return {
		requestId: latest!.requestId,
		answer: latest!.body,
		ids: [
			...new Set(ids.toLowerCase().match(new RegExp(workId, "g")) as string[]),
		],
	};
}

/**
 * Reads the approved pages from the requests saved on the Check. Tedix shows
 * them only to the session that holds the Check's running Attempt. Comments do
 * not count: a run writes those.
 */
export async function readApprovedWorkPages(
	gateway: AgentBrowserGateway,
	authorization: string,
	run: { id: string; isCheck: boolean },
	osUrl: string,
) {
	if (!run.isCheck)
		throw new Error("Only a Check can open Work pages by a saved decision.");
	const read = async (code: string) =>
		(await readGateway(gateway, authorization, code)).value;
	const answers = z.array(answerSchema).parse(
		await read(`async () => {
			const [{ data }, ...staff] = await Promise.all([
				work.list_work_interaction_audit({
					workItemId: ${JSON.stringify(run.id)}, states: ["resolved"], limit: 100,
				}),
				...["owner", "admin"].map((role) =>
					organizations.list_members({ role, status: "active", limit: 100 })),
			]);
			const admins = staff.flatMap(({ data }) => data.map(({ userId }) => userId)).filter(Boolean);
			const details = await Promise.all(data
				.filter(({ responseCount }) => responseCount > 0)
				.map(({ request }) => work.get_work_interaction({ requestId: request.id })));
			return details.flatMap(({ request, responses }) => responses.data.map((answer) => ({
				requestId: request.id,
				question: request.subject + "\\n" + request.prompt,
				body: answer.body,
				choice: typeof answer.metadata.decisionChoice === "string"
					? answer.metadata.decisionChoice : null,
				respondedAt: answer.respondedAt,
				byAdmin: answer.respondedByType === "user" && admins.includes(answer.respondedById),
			})));
		}`),
	);
	const { ids, ...decision } = approvedWorkIds(answers);
	const items = z
		.array(z.object({ id: z.uuid(), title: z.string() }))
		.length(ids.length)
		.parse(
			await read(`async () => await Promise.all(${JSON.stringify(ids)}.map(async (id) => {
				const { workItem } = await work.get_work_items_by_id({ id, view: "item" });
				return { id: workItem.id, title: workItem.title };
			}))`),
		);
	if (items.some(({ id }, index) => !id.startsWith(ids[index]!)))
		throw new Error("An approved Work ID did not resolve to its Work Item.");
	return {
		decision,
		pages: items.map(({ id, title }) => ({
			id,
			title,
			link: new URL(`/work/items/${id}`, osUrl),
		})),
	};
}

export type ApprovedWorkPage = Awaited<
	ReturnType<typeof readApprovedWorkPages>
>["pages"][number];

/** Whether the organization's host may receive this request. */
export function withinApproval(
	request: { method: string; url: URL; opensPage: boolean },
	links: URL[],
) {
	const { method, url, opensPage } = request;
	if (!opensPage) return onlyReads(method, url, links[0]!);
	return (
		method === "GET" &&
		(url.pathname.startsWith("/auth/session-broker/") ||
			links.some(({ pathname }) => pathname === url.pathname))
	);
}

/**
 * Limits a browser to the approved pages of one organization, reads only.
 * Set it before sign-in: that already opens the first page.
 */
export async function limitToApprovedPages(
	context: BrowserContext,
	links: URL[],
) {
	await context.routeWebSocket(
		() => true,
		(socket) => void socket.close(),
	);
	await context.route(
		(url) => url.origin === links[0]!.origin,
		(route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (isReadBatch(url)) return refuseReadBatch(route);
			return withinApproval(
				{
					method: request.method(),
					url,
					opensPage: request.isNavigationRequest(),
				},
				links,
			)
				? route.fallback()
				: route.abort();
		},
	);
}

/** Opens each approved page and reports what the account could see. */
export async function checkApprovedWork(
	context: BrowserContext,
	pages: ApprovedWorkPage[],
	screenshotDir: string,
) {
	const results = [];
	for (const { id, title, link } of pages) {
		const tab: Page = await context.newPage();
		let read: Response | undefined;
		tab.on("response", (response) => {
			if (
				new URL(response.url()).pathname === "/api/rpc/workItems/getById" &&
				response.request().postData()?.includes(id)
			)
				read = response;
		});
		const { screenshot, ...view } = await checkSignedInLink(
			tab,
			link,
			join(screenshotDir, id),
		);
		const stayed =
			view.finalHost === link.host && view.finalPath === link.pathname;
		// A page that led elsewhere is not an approved page; keep no picture.
		if (!stayed) await rm(screenshot);
		const titleShown = await tab
			.getByRole("heading", { name: plainWorkText(title), exact: true })
			.first()
			.isVisible();
		await tab.close();
		results.push({
			workItemId: id,
			opened: stayed && titleShown && read?.ok() === true,
			readStatus: read?.status() ?? null,
			...view,
			screenshot: stayed ? screenshot : null,
		});
	}
	return results;
}
