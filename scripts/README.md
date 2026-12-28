# Scripts

Commands that start Tedix on your computer, check a change and run releases.
You do not need to read this folder to contribute: start with the commands
below, from the repository root.

| You want to                             | Run                          |
| --------------------------------------- | ---------------------------- |
| Start Tedix on your computer            | `bun run-local`              |
| Work on the screens with sample data    | `bun run --cwd apps/os dev`  |
| Format the files you changed            | `bun run format <files>`     |
| Check the rules about where code lives  | `bun run lint:repo`          |
| Check the public guides and their links | `bun run docs:public:check`  |
| Look for secrets before you share code  | `bun run scan:secrets`       |
| Check the types of these scripts        | `bun run type-check:scripts` |
| Run the tests of these scripts          | `bun run test:scripts`       |

## What is where

| Place                                         | What it holds                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| `lint-*`, `check-*`, `report-*`               | Rules every change must follow, and reports. [AGENTS.md](AGENTS.md) explains each |
| `run-local.ts`, `local-*`                     | The local start, its sample data and the checks of that start                     |
| `dev-*.sh`, `clear-port.sh`, `cleanup-dev.sh` | Starting and stopping the development servers of this checkout                    |
| `*-check.ts` for chat, sign-in and MCP        | Checks of the running service with a test account; for maintainers                |
| `ci/`                                         | Which tests and type checks a change needs, and how they are split over machines  |
| `db/`                                         | Database migrations, history archive and customer data export                     |
| `dev/`                                        | Formatting, the push queue, worktree clean-up and reading service logs            |
| `docs/`                                       | Checks of the public guides                                                       |
| `eval/`                                       | Measurements of memory search and agent rules, run by hand                        |
| `lib/`                                        | Code the other scripts share                                                      |
| `mcp/`, `descope/`, `skills/`                 | Generators and set-up helpers for tools, connections and skills                   |
| `oss/`                                        | What may be public: files, licences and secrets                                   |
| `release/`                                    | Planning a command-line release and checking the service after a release          |
| `secrets/`                                    | Changing the master key                                                           |
| `selfhost/`                                   | Set-up and health reports for a Tedix you host yourself                           |
| `vite/`                                       | Shared build settings                                                             |

Files that end in `.test.ts` test the script with the same name. The ones
without a partner test code in `apps/`, which their first lines import.

## Add a script

Add one only when something will call it: a command in `package.json`, a CI
job, another script or a guide. Remove it in the same change that removes its
last caller. Put it in the folder of its subject.
