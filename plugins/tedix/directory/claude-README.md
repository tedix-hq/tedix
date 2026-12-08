# Tedix for Claude

Tedix is a platform for agents, apps, and work. This plugin connects Claude to
your Tedix organization, so Claude can see the work your team has handed off,
use your company's working instructions, hand a task to a tedi, and save
results where your colleagues can find them.

Installing the plugin gives Claude a connection, not power. Claude can only do
what you allow when you sign in, and your organization's access rules and
approvals still apply. Tedix Cloud is an invited beta; ask for access through
the [contact page](https://tedix.dev/contact/).

## Get started

1. Install **Tedix** from the Claude plugin directory.
2. The first time a skill needs Tedix, Claude asks you to sign in. Sign in in
   your browser, pick your organization and review the access it asks for.
3. Start a task, for example: "Connect my Tedix account" or "What Work is
   waiting for me in Tedix?"

The walkthrough for people is at
<https://docs.tedix.dev/learning-paths/first-plugin>.

## What the plugin contains and does

- **Skills** in `skills/`: written instructions that tell Claude how to find
  Work, resume it, delegate it to a tedi, build a Tedix app, save documents and
  sheets, and review whether Tedix fits a project.
- **One remote connection** in `.mcp.json`: the Tedix MCP server at
  `https://connect.mcp.tedix.dev/mcp`. You sign in to it with OAuth; the plugin
  holds no token, key or password.
- **Icons** in `assets/`.

The plugin runs no code on your computer. It has no hooks, no local MCP
server and no scripts, and it does not read files, environment variables or
saved logins from your machine.

What it sends and fetches:

- Tool calls go to the Tedix MCP server above, under the access you granted.
- The app-building skill links to its example app files in the public
  [tedix-hq/tedix-plugins](https://github.com/tedix-hq/tedix-plugins)
  repository on GitHub. Claude opens them only when you ask it to build an app
  from a starter.
- The review skill sends a sanitized review, with no code, names or personal
  data, to `https://api.tedix.dev/public/agent-review`. It does this only
  when you ask Claude to review Tedix and submit the feedback.

Some skills mention the Tedix command-line tool. The plugin does not install
it; those steps apply only if you installed and signed in to it yourself.

## Payments

The shared Tedix connection rejects paid tools and hides provider operations
that move money, such as charges, payouts, refunds and transfers. Installing
the plugin does not buy a subscription or authorize a payment.

## Privacy, support and license

[Privacy policy](https://tedix.dev/privacy/) ·
[Terms of service](https://tedix.dev/terms/) ·
[Report a security issue](mailto:security@tedix.dev)

This package is generated from
[`plugins/tedix`](https://github.com/tedix-hq/tedix/tree/main/plugins/tedix)
in [tedix-hq/tedix](https://github.com/tedix-hq/tedix). Questions and ideas go
to [GitHub Discussions](https://github.com/tedix-hq/tedix/discussions).
Licensed AGPL-3.0-only; see [LICENSE](LICENSE).
