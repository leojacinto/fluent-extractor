# fluent-extractor.mjs

Test in your sub-prod instance first, as with any build.

Command-line based batch automation of extracting Fluent code across scoped apps/instances, with automatic recovery when conversion breaks and a secret/host scan gate before anything pushes to git.

If you're doing one app by hand, use ServiceNow IDE. If you're doing many, check this out.

## Requirements

- Node.js ≥ 20, npm
- `now-sdk` auth alias already set up for the target instance (`npx @servicenow/sdk auth --add <url> --type basic --alias <alias> --username <user> --password-stdin`)
- The app's `sys_app` sys_id (or a local path to an existing repo with XML metadata)

## Usage

```bash
node fluent-extractor.mjs --mode instance --sysid <sys_app_sys_id> --alias <auth_alias> --packageName <name>
node fluent-extractor.mjs --mode repo --repoPath <path_to_xml_repo> --alias <auth_alias> --packageName <name>
```

Output lands in `./<packageName>/` next to this script, as its own git repo. Override with `--appDir <path>` if you don't want that.

Flags:
- `--gitRemote <url>` — push to a remote. Without this, it just commits locally.
- `--allowPush` — required to actually push if the host/secret scan (below) found anything. Without it, the run commits locally and exits 1.
- `--preserveHistory` — keep `.git` across re-runs and commit incrementally, instead of wiping and starting a fresh single-commit history each time (the default).
- `--maxCycles <n>` — how many init→transform→build retries to allow before giving up (default 10).

## What it does, in order

1. `now-sdk init --from <sysid>` — pulls the app's raw XML into `metadata/`.
2. `npm install`.
3. `now-sdk transform --table <list> --force` — converts XML to `.now.ts` Fluent source, one table at a time via an allowlist (not `--from .` — see "Why --table" below). If a table fails, the script drops it from the list and restarts the whole `init` cycle from scratch. Records in dropped tables stay as raw XML — they still deploy fine on `build`/`install`, they just don't get a Fluent source file.
4. `now-sdk build`. Same drop-and-restart logic if a specific generated file fails validation (e.g. a misnamed role).
5. **Host/secret scan** — greps every generated file and remaining XML for URLs and credential-shaped fields (`client_secret`, `password`, etc.), and checks whether removing that record would leave a dangling reference elsewhere in the app. Writes `host-secret-scan.json`. Prints one line per finding.
6. `git init` (if needed) → `git add -A` → commit, always.
7. Push, only if `--gitRemote` given AND (scan found nothing OR `--allowPush` passed). Otherwise stops after the local commit.

## Why `--table`, not `--from .`

`now-sdk transform --from .` looks like it reads the local `metadata/` directory, but it doesn't — it re-derives the record set live from the instance every time. Deleting a file locally to skip a bad record does nothing; it comes back on the next run. `--table <allowlist> --force` is the only way that actually excludes something: leave it off the list and it's never touched. That's why exclusions restart from a clean `init` instead of surgically removing a file.

## Known SDK limitations (auto-excluded)

- `sn_aia_*` (AI Agent Framework) — a plugin inside `now-sdk`'s transform chokes on a plain-text field it expects to be JSON5. Hardcoded exclusion in the script, seeded from a real crash, not a guess.
- Anything else that fails transform or build gets caught and excluded automatically, logged to `quarantine-log.json`, not silently dropped.

## What it doesn't do

- Doesn't decide whether a flagged host/secret is safe to remove — that's a human call. Open `host-secret-scan.json` and check each entry:
  - `file` / `table` / `sysId` — which record it is.
  - `hosts` / `secretFields` — what it found (a URL, or a field named like `client_secret`/`password`/etc).
  - `dependents` — other files in the export that reference this record's sysId. If empty, deleting the record won't leave a dangling reference in this app. If non-empty, those files will break if you delete it — you'd need to remove them too, or leave it.
  - `classification` — `has-dependents` or `no-dependents-found`, same thing as a one-word flag.
  - The scan never deletes anything, never pushes, never blocks the local commit — it only blocks `git push` (unless `--allowPush` is passed) when it finds something, so nothing public happens before a human has looked at the file.
- Doesn't guarantee 100% Fluent conversion. Some records will always end up as raw XML if the SDK can't parse them. This is an SDK ceiling, not a bug in this script.
- `--mode repo` is implemented but not yet run against a real repo — only `--mode instance` has real mileage.

## login-check.mjs

Separate, unrelated tool. Takes a CSV of ServiceNow instance URLs + free-text login details, attempts exactly one login per row (no retries — repeated failed logins can lock accounts), and writes the result into a new last column. Not part of the extraction pipeline.
