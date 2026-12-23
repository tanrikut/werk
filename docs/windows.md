# Windows x64 and Codex CLI

This fork runs the Electron desktop app and embedded PostgreSQL natively on Windows. No WSL distribution is required. The first launch may take a minute while the database initializes.

## Build

Use Node.js 24 and pnpm 12.4.2 from the repository root.

```powershell
npx --yes pnpm@12.4.2 install --frozen-lockfile
npx --yes pnpm@12.4.2 --filter @n8n-werk/desktop dist:win
```

The unsigned installer is under `apps/desktop/dist`. The Windows build uses the x64 binaries supplied by the locked packages, including node-pty. It keeps the app outside ASAR so the server can start the PostgreSQL executables from regular Windows paths. For development, run `npx --yes pnpm@12.4.2 desktop`.

## Use Codex in chat

Install Codex CLI with support for `--no-daemon` and use `codex login` to sign in with ChatGPT. Verify the account with `codex login status`. In Werk open a project containing one local folder, choose **Codex (ChatGPT)** in the composer and send a normal text message. If no other models are configured it is the default. Restart Werk if you install Codex while it is open.

Werk locates codex.exe through WERK_CODEX_EXE, PATH or the installed OpenAI.Codex Windows package. Chat uses noninteractive Codex execution. It removes the API key environment variables from the child process. The CLI manages sign-in. Never paste credentials into a chat.

Each message starts an ephemeral Codex run in the selected folder or worktree. Werk keeps the visible history and supplies recent text for follow-up questions (up to 24 previous messages and 64,000 characters). Progress and the final response appear in the conversation. Files and tool calls are handled by Codex. Attachments, Werk tools, bots, cloud projects and interactive escalation are outside this integration.

Read-only and Ask use the read-only Codex sandbox. Auto and Yolo use workspace-write. Escalation is disabled in both cases. To edit a project use Auto.

To run the optional subscription test from packages/host, set WERK_LIVE_CODEX=1 and run `node --import tsx --import ./raw-loader.mjs --test test/codex-chat.test.ts`. This sends a real request against a temporary project and consumes plan usage.
