# Linux server quick start

[English](linux.md) · [繁體中文](linux.zh-TW.md)

Prepare a Linux machine with Docker Engine and its Compose plugin, Bash, flock and a password-enabled Penpot account. The bundle needs no host Node.js, Git, display or browser. Use a private directory owned by your account. Only trusted administrators should have Docker access.

## Read your first design

1. Download the matching CPU architecture archive and its `.sha256` file. Run `sha256sum -c filename.tar.gz.sha256` in the download directory. Check for OK, extract and enter `penpot-better-mcp-linux`. A source checkout also works and builds the image in Docker on first use.
2. Run `./setup`. Paste a Penpot editor link or site URL, including any site subpath. Press Enter for Penpot Cloud. Check the displayed login domain before entering your email and hidden password. Use the editor's link for a file. Viewer and share links are unsupported. Main prompts follow the host locale. Set `PENPOT_SETUP_LANG=en` or `zh-TW` to override.
3. Setup reads the linked file and pages. With just a site, choose a team, project and file or run `./setup browse` later. Register on that site or accept a team invitation first if you have no account. For an empty list, create a workspace and file in Penpot or ask for an invitation. The wizard cannot sign in automatically to SSO/MFA-only sites.
4. If the Linux Codex CLI is present, review and approve the proposed connection. Existing entries are preserved. You can also run `./setup codex` later. Other trusted local clients can use the absolute path to `setup` as the stdio command and `["connect"]` as arguments.
5. Refresh tool discovery. Paste the workspace URL and ask your AI tool to list the file name and pages without editing. Run `./setup status` to check for a successful read. Setup probes are excluded from the client activity shown since startup.

**New connections start read-only.** Trial reads create no shapes and need neither Chromium nor the official MCP service. The latter may report unavailable before editing is enabled. Run `./setup enable-edit` when needed. Paste an optional link to preview file and page access. Check the site, account and client before typing EDIT. The official plugin can modify or delete any files, projects and teams this account can manage. The preview does not restrict the scope of that permission. Ask the agent to confirm the page and current values before authorizing concrete changes.

With an empty project, authorize editing and ask the agent to use `create_file` to create the first blank design.

## Private certificate authorities

For a self-hosted HTTPS site, place only your administrator's trusted CA certificate(s) in PEM format in `.state/penpot-ca.pem` before setup. Create the private directory with `mkdir -p -m 700 .state`. Run `PENPOT_CA_FILE=.state/penpot-ca.pem ./setup` once. The installer records that path. For an existing installation, upgrade first, run `./setup stop`, add that setting to `.env` and run `./setup start`. Restart after rotation. Remove the setting to restore default trust.

The gateway and login helper add these roots to their process trust. Managed Chromium uses a temporary Linux NSS database. Only install roots you trust for every HTTPS host these processes visit. Do not supply server leaf certificates or keys. Check the chain, hostname and file readability if login fails. Native use of this option requires Node 22.19+ or 24.5+ and Linux `libnss3-tools` for Chromium. The Docker image includes both.

## Unattended password login

For a password-enabled service account, supply a private single-line password file, readable only by the installation user (mode 0600 or 0400). Provision it through your secret manager inside `.state`. Keep the password out of the command line, logs and `.env`. In a new private installation directory prepare `.env` with the site and both login settings below, then run `./setup`. For an existing installation, upgrade, run `./setup stop`, add only the login settings for the same account, and run `./setup start`. For multiple installations choose a unique Compose project name and loopback port.

```dotenv
PENPOT_BASE_URL=https://design.example.org/penpot/
PENPOT_MCP_ROUTING=paired
PENPOT_LOGIN_EMAIL=agent@example.org
PENPOT_LOGIN_PASSWORD_FILE=.state/penpot-password
```

Check `./setup status`. This mode adds a profile check before authenticated backend requests and editor use. The gateway shares concurrent checks and signs in on first use or when the session expires. After a failed password login the process waits one minute before another attempt. Network failures, permission denials and account mismatches do not prompt password retries. Renewal never replays edits, changes client privileges or enables MCP automatically. Use `./setup enable-edit` explicitly. SSO and MFA challenges require separate handling.

Managed installations bind client access to the original `.state/session.json`. If that file is missing or has changed outside setup, check the configuration and run `./setup login` with the original account to restore the binding.

Runtime renewals stay in memory. The read-only mount and pinned session file are unchanged. After restart the gateway rechecks that file and signs in again if needed. Each editor confirms saves before reopening with renewed cookies, which resets temporary Plugin storage. Replace the password file for the next sign-in. Use `./setup login` to refresh the stored session immediately. Remove both settings and restart before switching accounts. With native Node or manual Compose the same options work for the gateway and the login helper.

## Choosing an editing mode

Check `./setup status` for the edit credential's batch mode. The default `auto` assumes every writer uses this gateway. Eligible layer edits, fixed boards and new simple Flex boards can bypass Chromium. Check the [routing limits](agent-guide.md#choose-one-route-for-the-batch). Ask your agent to preview the batch with `dryRun` and use the reviewed version on submission.

When people or other services are also writing, tell the agent “Use Browser mode for this file” to avoid overwriting others with direct writes. To require the plugin for the whole installation, finish active work, run `./setup stop`, set `PENPOT_WRITE_MODE=browser` in the installation's `.env`, then run `./setup start` and `./setup status`. Set it back to `auto` to restore automatic routing. Run `./setup upgrade` first for an older installation.

## Connect from another machine

- A trusted VM administrator can use stdio with `ssh -T <host> /path/to/setup connect`.
- Other users do not need Docker access. Run `./setup add design` and `./setup export design` on the server. Send `.state/connections/design.json` via a secure channel. It contains a bearer credential. Keep it out of chat and Git.
- Forward `ssh -N -L 4545:127.0.0.1:4545 <host>`. Import the settings in a client supporting Streamable HTTP and the Authorization header or place the token in the client's secret store. Setup listens on 127.0.0.1 and tries ports 4545 through 4565 if the default is busy. Adjust both ends to the selected port. To request a specific port use `GATEWAY_PORT=4546 ./setup` on first install. Keep the gateway and sidecar off the public internet.

## Everyday tasks

| Task | Command |
|---|---|
| Check one file | `./setup test`, then paste an editor URL |
| Check login, activity or access | `./setup status` and `./setup clients` |
| Add an agent | `./setup add review`, followed by `./setup codex review`, `./setup connect review` or `./setup export review` |
| Enable edits | `./setup enable-edit review`, then refresh the client tools |
| Pause editing or remove access | `./setup read-only review` or `./setup revoke review`. Accepted work finishes first. The last downgrade stops the official service |
| Remove a setup-created Codex registration | `./setup remove-codex review`. Edited registrations are preserved. A private backup of existing settings stays in the Codex configuration directory |
| Renew expired credentials | `./setup login` for the same account. Existing client tokens remain valid. Reopen documents after restart |
| Switch accounts on the same site | `./setup switch-account newname`. Choose a new alphanumeric name, optionally with underscores or hyphens. Resolve outstanding recovery records first. Approval revokes old clients, keeps a private backup and creates one new read-only client |
| Recover after an unknown save or rollback | `./setup status` shows how many files need review. Run `./setup recover` and paste a workspace link or press Enter to search accessible file lists. Check the saved design before typing RESUME. A newer revision requires another review. The original script is never replayed |
| Stop or start | `./setup stop` and `./setup start`. Shutdown waits for work and saves |
| Upgrade or roll back | Extract the new bundle in place. Run `./setup upgrade`. A failed startup or authenticated check triggers an attempt to restore the previous gateway image and Compose settings. Use `./setup rollback` for a manual rollback. Keep the previous Docker image and release archive |

## Maintenance

If the original editor still cannot confirm saving after RESUME, press Enter to keep the editor and the pause. Try again after restoring connectivity. **DISCARD can lose unsaved changes** in the managed editors of that file. Use this separate confirmation only if you have reviewed the saved copy and accept losing the remaining edits. A change to the saved copy during recovery requires another review.

- `PENPOT_PREVIEW_CONCURRENCY` limits simultaneous PNG requests to the official Plugin per batch. The default `auto` divides the CPUs available to the gateway by `PENPOT_MAX_WORKERS`, rounds down and clamps the result to 1–4. To override it, set 1–4 in `.env` and run `./setup stop` and `./setup start`. Try `1` on a busy shared Penpot exporter. Synchronous rendering benefits little from higher settings.
- `PENPOT_SAVE_REPLY_MS` sets a reply target for write verification, including queue time. It defaults to 55,000 ms, capped by `PENPOT_TIMEOUT_MS`. A running plugin or backend call may take longer. Change `.env` and run `./setup stop` and `./setup start` to apply. `SAVE_PENDING` means verification continues without returning script output or temporary ID mappings. Do not resend. Check saved objects with `read_document` and review locally if it reports `recovery`.
- Keep one site and account per installation. The initial client is named default. After switching accounts, specify the new name for `connect`, `codex`, `export` and permission commands. Use distinct credentials for each agent. They share one scheduler, with sequential operations across all pages of a file. Idle browsers close after ten minutes. On a small host consider setting `PENPOT_MAX_WORKERS=1` in `.env`, then run `./setup stop` and `./setup start`.
- Protect `.env` and all of `.state`. Include `.state/recovery` in backups. Avoid replacing session files manually or deleting recovery records. Restarting does not clear paused writes. Removing a client does not revoke the upstream Penpot key.
- For a manual deployment check the site version and keep any required older `PENPOT_MCP_IMAGE`. After pending work finishes, run `./setup adopt`. Type KEEP to retain existing editing access. Setup backs up configuration and reuses the credential. Ordinary reruns preserve settings. Updating this gateway does not upgrade Penpot or the database.
- The default targets Penpot 2.20.0. First-time editing needs the pinned official MCP image. For 2.18.6 set `PENPOT_MCP_IMAGE=penpotapp/mcp@sha256:08292a1e3b6e0993a6eae8f6b6f5cdce6aa69023327511400b3dc8dd0f69c8fa` and `PENPOT_MCP_ROUTING=explicit` before enabling edits. Saved reads can remain available during plugin version mismatches.
