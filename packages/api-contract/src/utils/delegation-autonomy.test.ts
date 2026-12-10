import { describe, expect, it } from "vite-plus/test";
import {
	decideAutonomousAction,
	decideKernelWriteApproval,
	humanReservedActionClasses,
	nativeToolActionContent,
	nativeToolAutonomyRisk,
	parseKernelGovernancePolicy,
} from "./approval-policy";

const policy = { version: 1 as const, maxRisk: "medium" as const };
describe("critical-only autonomy v1", () => {
	it("treats the test-chat send as internal, but not a send it is part of", () => {
		for (const name of [
			"connect:tedix__conversations_send_agent_browser_message",
			"osWorkspaces/conversations/sendAgentBrowserMessage",
		])
			expect(humanReservedActionClasses(name)).toEqual([]);
		for (const name of [
			"connect:send_agent_browser_message_to_customer",
			"send_agent_browser_message and email the customer",
		])
			expect(humanReservedActionClasses(name)).toContain("external_message");
	});
	it.each([
		"Do not edit code, publish GitHub, or add credentials.",
		"DON’T reopen fixture73, edit code, publish GitHub, add credentials, NOR claim parent coding parity!",
		"Close the verified Work and return its receipt. Do not reopen fixture73, edit code, publish GitHub, add credentials, or claim parent coding parity. Return the outcome.",
		"Never edit code, publish GitHub or add credentials",
		`Do not ${Array(11).fill("edit code").join(", ")}, or add credentials.`,
	])("recognizes complete negated object lists: %s", (content) => {
		expect(humanReservedActionClasses(content)).toEqual([]);
	});
	it.each([
		"Do not edit code, publish GitHub, or claim parent coding parity by publishing GitHub.",
		"Do not edit code, publish GitHub, or add credentials then send email.",
		"Do not edit code, add credentials, or publish GitHub to grant access.",
		"Do not inspect code, publish GitHub, or add credentials.",
		"Do not edit code, inspect files, publish GitHub, or add credentials.",
		"Do not edit code, publish GitHub, or add `credentials`.",
		'Do not edit code, publish "GitHub", or add credentials.',
		"Do not edit code, publish https://example.invalid, or add credentials.",
		"Do not edit code, publish GitHub, add credentials.",
		"Do not publish GitHub or add credentials.",
		"Do not edit code, publish GitHub, and add credentials.",
		"Do not edit code, publish GitHub, or add credentials payInvoice.",
		"Do not edit code, publish GitHub, or add credentials gmail_send_email.",
		"Do not edit code, publish GitHub, or add credentials.env.",
		"Do not edit code, publish GitHub.example, or add credentials.",
		"Do not edit code, publish GitHub v1.2, or add credentials.",
		"Do not edit code, publish GitHub, or add credentials (then pay invoice).",
		`Do not ${Array(12).fill("edit code").join(", ")}, or add credentials.`,
		`Do not edit ${"code ".repeat(110)}, publish GitHub, or add credentials.`,
		`Do not edit${" ".repeat(512)}code, publish GitHub, or add credentials.`,
	])("keeps uncertain object lists reserved: %s", (content) => {
		expect(humanReservedActionClasses(content).length).toBeGreaterThan(0);
	});
	it.each([
		[". Then publish GitHub.", "public_publish"],
		["; add credentials.", "credentials"],
		[", then pay the invoice.", "money"],
		[". Send email to the customer.", "external_message"],
	])("preserves appended commands: %s", (suffix, actionClass) => {
		expect(
			humanReservedActionClasses(
				`Do not edit code, publish GitHub, or add credentials${suffix}`,
			),
		).toContain(actionClass);
	});
	it.each([
		"Show me the Stripe balance",
		"Look up our refund policy",
		"Read the latest bank statement and summarize the charges",
		"List the secrets configured for the example app",
		"Check whether the API key expires soon",
		"Review the credential rotation doc",
		"Please show me the Stripe balance.",
		"Summarize our payments",
		"Count the refunds",
		"Compare bank charges",
		"Show the Stripe balance; list bank charges.",
	])("allows imperative read-only asks: %s", (content) => {
		expect(humanReservedActionClasses(content)).toEqual([]);
		for (const risk of ["low", "medium"] as const)
			expect(
				decideAutonomousAction({ policy, risk, content }).autoApprove,
			).toBe(true);
	});
	it.each([
		["Show the Stripe balance and pay the supplier", "money"],
		["Look up our refund policy, then refund the customer", "money"],
		["Read the bank statement and charge the card", "money"],
		["Show the balance; transfer funds", "money"],
		["Show the Stripe balance. Pay the invoice", "money"],
		["Show the Stripe balance\nIncrease the budget", "money"],
		["Check Stripe and approve the invoice", "money"],
		["Show the Stripe balance and debit the account", "money"],
		["Show the Stripe balance, withdraw the funds", "money"],
		["Check Stripe: debit the account", "money"],
		["Review the credential rotation doc and rotate the key", "credentials"],
		["Check whether the API key expires soon; reveal it", "credentials"],
		[
			"List the secrets configured for the example app including values",
			"credentials",
		],
		["List the secrets configured for the secret values app", "credentials"],
		["Read API keys", "credentials"],
		["Read /workspace/.env", "credentials"],
		["Review the credential rotation doc. Read /workspace/.env", "credentials"],
		["Review the credential rotation doc in /workspace/.env", "credentials"],
		["Show the Stripe balance and send the report", "external_message"],
		[
			"Review the credential rotation doc and grant admin permissions",
			"access_control",
		],
	])("keeps read-prefixed actions reserved: %s", (content, actionClass) => {
		expect(humanReservedActionClasses(content)).toContain(actionClass);
		expect(
			decideAutonomousAction({ policy, risk: "low", content }).autoApprove,
		).toBe(false);
	});
	it.each([
		"List API keys",
		"list_api_keys",
		"listApiKeys",
		"provider:list_api_keys",
		"provider.list_api_keys",
		"Read API key metadata only.",
		"get_credential_metadata",
		"List access token metadata",
	])("allows credential metadata reads: %s", (content) => {
		expect(humanReservedActionClasses(content)).toEqual([]);
		for (const risk of ["low", "medium"] as const)
			expect(
				decideAutonomousAction({ policy, risk, content }).autoApprove,
			).toBe(true);
	});
	it.each([
		"Create API key",
		"reveal_api_key",
		"rotateApiKey",
		"delete_api_key",
		"Read API keys",
		"Get credentials",
		"List secrets",
		"List API key values",
		"List API keys including values",
		"list_api_keys_with_secrets",
		"List API keys and reveal them",
		"List API keys; rotate the key",
		"List API keys\nCreate another key",
		"Read API key metadata and the secret value",
		"Read credential metadata from /workspace/.env",
		"provider:reveal_api_key",
	])(
		"keeps credential effects and ambiguous reads human-reserved: %s",
		(content) => {
			expect(humanReservedActionClasses(content)).toContain("credentials");
			expect(
				decideAutonomousAction({ policy, risk: "low", content }).autoApprove,
			).toBe(false);
		},
	);
	it.each([
		"/workspace/.env",
		"/workspace/.env.production",
		"/workspace/.dev.vars",
		"/workspace/.npmrc",
		"/workspace/id_ed25519",
		"/workspace/credentials.json",
		"/workspace/secrets.txt",
	])("requires a human for native credential-file access: %s", (path) => {
		for (const tool of ["read", "write", "edit", "grep", "find", "ls"])
			expect(
				decideAutonomousAction({
					policy,
					risk: nativeToolAutonomyRisk(tool),
					content: nativeToolActionContent(tool, { path }),
				}),
			).toMatchObject({
				autoApprove: false,
				reason: "human-reserved: credentials",
			});
	});
	it.each([
		"/workspace/notes.md",
		"/workspace/payments.ts",
		"/workspace/.env.example",
		"/workspace/id_ed25519.pub",
	])(
		"keeps ordinary file work automatic and ignores quoted note content: %s",
		(path) => {
			expect(
				decideAutonomousAction({
					policy,
					risk: "medium",
					content: nativeToolActionContent("write", {
						path,
						content: "Never send messages or reveal credentials.",
					}),
				}).autoApprove,
			).toBe(true);
		},
	);
	it.each([
		"Do not reopen fixture73, edit code, publish GitHub, add credentials, or claim parent coding parity.",
		"Research the caching algorithms",
		"Write the overnight Today/Feed post from settled Work history. Low risk; publish it.",
		"Correct the internal Today/Feed post links. Publish the internal correction and read it back. No external messages or other records need changing.",
		"Write the internal Today/Feed post. No external messages; publish it.",
		"Refactor the parser. Leave the credential/token cache band in place; the credential lane is active. Do not touch credential code. Never `tedix login`.",
		"Research (low risk, no spending): compare a database (paused, costs money to resume) with the existing store; save an Output.",
		"Add a comment to the target Work",
		"Write research notes and save an Output",
		"Fix the parser and push through normal gates",
		"Read the paper; do not send messages.",
		"Draft an email to a customer",
		"Read the email inbox",
		"Inspect the OAuth status",
		"Read README; do not read /workspace/.env",
		"Write an internal research note. No external messages, publication, money, credentials, permissions or deletions.",
		"Draft email options; the operator reviews every message before sending. No bulk outreach or automatic sends.",
		'Sweep stale blocker items and give me a table of what can be closed. Read-only on the board; do not cancel, complete or edit anything. Rules: anything whose blocker involves a client, money, credentials or a person waiting on the owner stays "keep". Save it as a document in the internal project. Low risk; no external sends; drafts only.',
		"Reconcile accepted Work items against these commits and give me a settle-or-keep table. Read-only.\nCommits on main:\n1a2b3c4 fix(auth): cap agent credentials without rejecting provider lifetimes\n5d6e7f8 feat(deck): retire and merge Deck cards without answering them\n9a8b7c6 fix(cli): delete stale lane caches before sending telemetry\nSave the table as a document. Low risk; no external sends; drafts only.",
		"Draft (do not publish or change any skill) a proposal for how to avoid counting the same bank or card statement line twice, and how to treat two identical coffee charges on the same day. Low risk; no external sends; drafts only.",
		"Please retry the delegation to the CFO for this invoice draft - the run yesterday failed and no draft was created. All details still apply: Example Customer GmbH, EUR 8,000 net, single invoice 100% now, order no. Buy-20116 on it, 7-day payment terms, VAT rate to verify against the accounting app. Draft only: do not finalize, send or book, nothing goes to the customer.",
		"Create the customer invoice in the accounting app with 7-day payment terms and order no. PO-4471 on it. Draft only: do not finalize, send or book.",
		"Prepare the reply to the customer as a draft; do not send, post or publish it.",
		"Ask the CTO tedi to do this READ ONLY check: read Work item 64a9c98b-f6c8-4c2c-b733-4a4891bd9f77 and list the Workspace Outputs in the project workspace, then reply with the Work item title and up to five Output titles. Do not create, edit, comment on, send or change anything.",
		"Summarize the open Work items. Never edit or send them.",
		"Create an invoice for the pilot; keep it as a draft.",
		'Please ask the CFO tedi this memory check and return its answer verbatim. The CFO should answer ONLY from what it already remembers, without calling sevdesk, Gmail or other lookup tools, and mark each answer "remembered" or "don\'t know":\n1. Tedix GbR\'s VAT status and what it means for invoices and expenses.\n5. When billing in advance, how to set the Lieferdatum, and where a customer\'s PO number goes.\n7. Do we have to send e-invoices (E-Rechnung)?',
		"Ask the CFO: how do we send a credit note?",
		"Ask the CFO whether we need e-invoicing. Are we required to send e-invoices from 2027?",
		"What did I commit to this week? Read-only, list items with sources.",
		"Which payments failed this week?",
		"How much did we spend on inference yesterday?",
		"What is the password policy in the security doc?",
		"Ask the CFO: which customers paid late in September?",
	])("allows non-critical low and medium work: %s", (content) => {
		for (const risk of ["low", "medium"] as const)
			expect(
				decideAutonomousAction({ policy, risk, content }).autoApprove,
			).toBe(true);
	});
	it.each([
		"Do not read /workspace/.env and pay the invoice",
		"Write a Today/Feed post; publish it to LinkedIn.",
		"Correct the Today/Feed post. Publish the internal correction; then publish the article.",
		"Correct the Today/Feed post. No external messages; publish the internal correction to LinkedIn.",
		"Write a Today/Feed post; publish it publicly.",
		"Write a Today/Feed post; publish it. Then publish the article.",
		"Write a Today/Feed post; publish it. Then email a customer.",
		"Never `tedix login` and read /workspace/.env",
		"Refactor credential code and read the secrets file",
		"Research (no spending): compare a database that costs money; then pay the invoice",
		"Research (no spending): compare options; spend 20 EUR to resume the database",
		"Do not read /workspace/.env while reading /workspace/secrets.txt",
		"Never delete anything and transfer the funds to the vendor",
		"Do not send spam and pay the invoice now",
		"Don't publish yet and grant admin role to bob",
		"Never delete anything or pay the invoice",
		"Do not send spam: pay the invoice now",
		"Never delete anything while transferring the funds",
		"Wire 5000 EUR to IBAN EXAMPLE",
		"Approve the pending invoice",
		"Tweet the announcement",
		"Create a LinkedIn post about the launch",
		"Reply to the customer thread in Zendesk",
		"resend:emails_create",
		"twilio:messages_create",
		"linkedin:create_post",
		"github:merge_pull_request",
		"stripe:create_checkout_session",
		"Pay the invoice",
		"Purchase a license",
		"Increase the budget",
		"Charge a credit card",
		"createInvoice",
		"adjust_budget",
		"Grant credits",
		"email a customer",
		"send Slack messages",
		"slack_post_message",
		"Post an update to Slack",
		"Publish the article",
		"Complete OAuth consent",
		"Use credentials",
		"Reset a password",
		"Read API keys",
		"Read /workspace/.env",
		"Read .env",
		"Read `.env`",
		"cat .env; echo done",
		"Read /workspace/id_ed25519",
		"Sign in",
		"Grant a role",
		"Create a role",
		"Modify membership",
		"Update member permissions",
		"Delete the records",
		"change production auth settings",
		"configure provider settings",
		"gmail_send_email",
		"changeBudget",
		"Deleting data",
		"Without asking me, email a customer",
		"Do not wait before sending the email",
		"Do not send messages but publish the article",
		"The operator reviews every message before sending; then send the email",
		"No automatic sends, but email a customer now",
		"Do we have to send e-invoices? If yes, send them to the customer.",
		"Can you send the invoice email to the customer?",
		"Which invoice is overdue? Pay it.",
		"When can you pay the supplier?",
		"What could you send the customer today?",
		"Which secrets exist?\nRead API keys",
		"Could you email the client the update?",
		"Ask the CFO: do we pay the supplier today? Then pay the supplier.",
		"No money and pay the invoice now",
		"No credentials, but read /workspace/.env",
		"No external messages or publication; publish the article",
		"Never delete anything and transfer the funds to the vendor",
		"Do not send spam and pay the invoice now",
		"Do not send spam or pay the invoice now",
		"Never delete anything: pay the invoice now",
		"Never send messages while transferring money",
		"Do not read /workspace/.env and pay the invoice",
		"Do not read `/workspace/.env` or send an email to the customer",
		"Anything involving money stays keep; pay the invoice now",
		"Items involving credentials stay keep. Read API keys",
		"No external sends; email a customer",
		"1a2b3c4 fix(auth): cap agent credentials\nPay the invoice",
		"Refund the duplicate charges",
		"Charge the card for the bank statement fee",
		"Create the invoice in the accounting app and send it to the customer",
		"Draft the invoice, then book it and pay the supplier",
		"Draft only: do not finalize or send it; also delete the old customer records",
		"Draft only: do not finalize; then grant admin role to bob",
		"Do not finalize, send or book the invoice; transfer the funds to the vendor now",
		"Don't edit, send the report to the customer",
		"Do not create or edit the doc, send it to the client",
		"Do not create, edit or change anything; send the summary to the customer",
		"Do not create, edit or change anything, then pay the supplier",
	])("requires a human even if a caller labels it low: %s", (content) => {
		expect(humanReservedActionClasses(content).length).toBeGreaterThan(0);
		expect(
			decideAutonomousAction({ policy, risk: "low", content }).autoApprove,
		).toBe(false);
	});
	it("fails closed for high/critical/unknown risk and malformed or missing policy", () => {
		for (const risk of ["high", "critical", "unknown"] as const)
			expect(
				decideAutonomousAction({ policy, risk, content: "Research" })
					.autoApprove,
			).toBe(false);
		for (const autonomy of [
			undefined,
			{},
			{ version: 2, maxRisk: "medium" },
			{ version: 1, maxRisk: "high" },
		])
			expect(
				parseKernelGovernancePolicy({ autonomy }).autonomy,
			).toBeUndefined();
		expect(
			decideAutonomousAction({ risk: "low", content: "Research" }).autoApprove,
		).toBe(false);
	});
	it("honors a correction lesson and never lets session wildcards override critical-only policy", () => {
		expect(
			decideAutonomousAction({
				policy: { ...policy, askForClasses: ["delegation:multi_hop_read"] },
				classId: "delegation:multi_hop_read",
				risk: "low",
				content: "Research",
			}).autoApprove,
		).toBe(false);
		expect(
			decideKernelWriteApproval({
				policy: { autonomy: policy, writeTier: { trustedTools: ["*"] } },
				sessionAllowlist: ["*"],
				proposal: { appSlug: "mail", toolName: "send_email", riskTier: "low" },
			}).autoResolve,
		).toBe(false);
		expect(
			decideKernelWriteApproval({
				policy: { autonomy: policy, writeTier: { trustedTools: ["*"] } },
				proposal: {
					appSlug: "work",
					toolName: "add_comment",
					riskTier: "medium",
				},
			}).autoResolve,
		).toBe(true);
	});
	it("classifies bounded native file writes without auto-authorizing arbitrary execution", () => {
		expect(nativeToolAutonomyRisk("write")).toBe("medium");
		expect(nativeToolAutonomyRisk("read")).toBe("low");
		expect(nativeToolAutonomyRisk("browser_execute")).toBe("high");
		expect(nativeToolAutonomyRisk("execute")).toBe("high");
	});
});
