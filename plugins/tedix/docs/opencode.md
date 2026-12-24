# OpenCode

OpenCode loads the Tedix adapter directory named in its configuration.
The Tedix desktop app adds it with **Add** under **Coding tools**, and
`tedix setup agents --opencode --yes` does the same from a terminal: it keeps
a copy of the published plugin in `~/.tedix/plugins/opencode` and
names its `.opencode-plugin` directory in your OpenCode settings.

To install Tedix from a checkout of this repository instead, add the
plugin directory to `~/.config/opencode/opencode.json` (or `opencode.jsonc`):

```jsonc
{
	"plugin": ["/absolute/path/to/tedix/plugins/tedix/.opencode-plugin"],
}
```

The generated `tedix-hq/tedix-plugins` repository contains the same adapter at
`<checkout>/.opencode-plugin`. Keep its complete checkout so the adapter can read
the root release manifest, MCP configuration and shared skills. Both distributions
use the version in `plugin.json`; the OpenCode module has no separate version.

The same entry works in OpenCode 1 (the `opencode` CLI, 1.18.29 or newer) and
OpenCode 2 (including the macOS desktop app, which runs its own bundled
server). Name the directory, not a file: OpenCode 2 loads only plugin
directories, and both versions resolve its `index.js`. That module exports one
plugin with a `server()` entry for OpenCode 1 and a `setup()` entry for
OpenCode 2. The older `.opencode-plugin/tedix.js` path still loads in OpenCode 1
only; replace it with the directory.

Restart OpenCode, then connect and check:

```sh
opencode mcp auth tedix
opencode mcp list
opencode debug config
```

In the desktop app, the skills appear under Settings, Extensions, Skills. The
app's server reports the plugin and the MCP connection:

```sh
opencode api GET /api/plugin -H "x-opencode-directory:$PWD"
opencode api GET /api/mcp -H "x-opencode-directory:$PWD"
```

`opencode mcp auth tedix` opens the shared Tedix consent page. Complete it
yourself; installing the plugin grants no access.

## Use your organization's models

You can chat in OpenCode with the models your organization allows, without an
account at a model vendor. This is a second sign-in, separate from the Tedix
tools connection above. Signing in to one never gives access to the other.

1. Start the sign-in. In OpenCode 1, run
   `opencode auth login --provider tedix`. In OpenCode 2, run
   `opencode auth login tedix`, or connect **Tedix** from the app's provider list.
2. In the browser, choose one organization and select the model permission.
3. Restart OpenCode 1. OpenCode 2 shows the models right away.

The models appear under **Tedix**. To check the list, run `opencode models`. An
owner decides which models are allowed, and each request counts toward your
organization's usage and limits. To sign out, run `opencode auth logout`.

If the browser page or OpenCode reports a problem:

| Message                                 | What to do                                                                              |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| This sign-in does not allow models      | Sign in again and select the model permission on the Tedix page.                        |
| single organization grant required      | Sign in again and choose exactly one organization.                                      |
| Another sign-in is using port 19876     | Finish or close the other sign-in, such as `opencode mcp auth tedix`, then try again.   |
| Sign in to Tedix models again           | The sign-in ended or was revoked. Start again from step 1.                              |
| No **Tedix** models after you signed in | In OpenCode 1, restart, then look for "Tedix models are unavailable" in OpenCode's log. |

The models accept text only. To leave this provider out, set `"models": false`
in the plugin options below.

## Running a manual check from a script

When the prompt is an argument and you have no input to pipe, close stdin:

```sh
opencode run --format json "Reply with STARTUP_OK. Do not use tools." </dev/null
```

OpenCode 1.19.6 reads non-terminal stdin until EOF even when a prompt is
supplied. An inherited pipe that stays open leaves the log at `init`, before
a session is created. Close the pipe after writing the prompt, or use
`/dev/null` for argument-only prompts. The Tedix runner already writes its
brief and closes the child's stdin.

## What the plugin adds

| Capability             | Claude Code and Codex                           | OpenCode plugin                                                                                                  |
| ---------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| MCP connection         | `.mcp.json`, host OAuth                         | `mcp.tedix`, OAuth with a public CIMD client ID                                                                  |
| Skills                 | `skills/`                                       | The same `skills/` directory: `skills.paths` in OpenCode 1, registered skills in OpenCode 2                      |
| Agent-Session identity | Native session ID in the shell                  | `TEDIX_AGENT_SESSION=opencode:<ses_…>` and the version and model in each shell                                   |
| `SessionStart`         | `tedix hooks session-start`                     | First prompt of a session, as a synthetic `<tedix-context>` part (OpenCode 2: system text on each model request) |
| `UserPromptSubmit`     | `tedix hooks prompt-context`                    | Every user prompt, in the same part                                                                              |
| `PreToolUse` recall    | `tedix hooks situational-recall`                | Shell, edit, write and patch tools; lessons are appended to the tool result                                      |
| Decision capture       | `capture-reply`, `capture-stop`                 | User prompts and `session.idle`, using the same opt-in and redaction                                             |
| Request ledger         | Prompt and turn capture                         | The same ledger, scoped to the OpenCode session                                                                  |
| Await-reply wake       | Claude background wake; Codex Stop continuation | Idle listener runs `await-input`; a framed answer resumes the session as a synthetic message                     |
| Turn-status reporter   | `tedix hooks status`                            | Prompt, idle, permission, tool, error and deletion events; same opt-in                                           |
| Repository rules       | `AGENTS.md`                                     | `AGENTS.md`, read natively by OpenCode                                                                           |

The plugin adds the MCP entry only when your configuration has no `mcp.tedix`
of its own. Subagent sessions use their parent's Agent-Session and receive no
prompt context, as in Claude Code. `tedix agent start` reads the harness,
version and model from the shell, so coding Work needs no extra flags.

The hooks run `tedix hooks <name> --host opencode` in the installed Tedix CLI,
which needs a release that supports `--host opencode` (after 0.15.1). Without
the CLI, or with an older one, they add nothing and never block a turn. The
`SessionStart` preflight keeps its opt-in: a repository binding or
`TEDIX_PLUGIN_PREFLIGHT=1`.

Decision capture and the request ledger keep their existing local decision-capture
opt-in (`tedix setup agents context enable-decision-capture`). Status reporting
requires `~/.tedix/agent-status.json` or `TEDIX_AGENT_STATUS=1`. These hooks require
the CLI release containing the lifecycle hooks and a server release accepting the
`opencode` reporting harness; installing the plugin alone does not update either.

The idle listener records assistant text since the latest user message in the
ledger (up to 100 messages); decision capture and status use the final message.
It waits in the background for an answer to that
exact turn. A new prompt or session deletion cancels the wait, duplicate idle
events do not recapture a turn, and synthetic wake messages are never captured as
user replies. Permission events only report that approval is needed; OpenCode
still owns the permission decision. Subagent events do not capture or report
independent turns.

Options use OpenCode 1's tuple form, which OpenCode 2 also reads:

```jsonc
{
	"plugin": [
		[
			"/absolute/path/to/tedix/plugins/tedix/.opencode-plugin",
			{ "hooks": false },
		],
	],
}
```

`"hooks": false` keeps the MCP connection, skills and identity without any
CLI hook. `"mcp": false` leaves the MCP entry to your own configuration.
`"models": false` leaves out the Tedix models provider.

## OAuth

Tedix Connect does not offer dynamic client registration, which OpenCode would
otherwise try. The plugin names the public client
`https://os.tedix.dev/.well-known/oauth-client/opencode.json`, whose only
redirect is OpenCode's default callback,
`http://127.0.0.1:19876/mcp/oauth/callback`. Keep OpenCode's default
`callbackPort`. The client must appear as a verified client of the selected
MCP resource before Tedix can save consent.

The models sign-in uses the same client and callback, with its own issuer,
consent and refresh token. It asks for `https://api.tedix.dev/v1` and only
`inference.invoke`, and the plugin refuses any broader token. OpenCode keeps
these tokens under the `tedix` provider, apart from its MCP tokens.
