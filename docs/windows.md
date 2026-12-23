# Windows x64 and Codex CLI

This fork runs the Electron desktop app and embedded PostgreSQL natively on Windows. No WSL distribution is required. The first launch may take a minute while the database initializes.

## Build

Use Node.js 24 and pnpm 12.4.2 from the repository root.

```powershell
npx --yes pnpm@12.4.2 install --frozen-lockfile
npx --yes pnpm@12.4.2 --filter @n8n-werk/desktop dist:win
```

The unsigned installer is under `apps/desktop/dist`. The Windows build uses the x64 binaries supplied by the locked packages, including node-pty. It keeps the app outside ASAR so the server can start the PostgreSQL executables from regular Windows paths. For development, run `npx --yes pnpm@12.4.2 desktop`.

## Use Codex App Server in chat and bots

Install a Codex CLI with App Server support (tested with 0.180.0-alpha.5). Use `codex login` to sign in with ChatGPT and check `codex login status`. Restart Werk after installing Codex. Werk finds codex.exe via WERK_CODEX_EXE, PATH or the installed OpenAI.Codex Windows package.

Open a local project with one folder and choose **Codex (ChatGPT)** in the composer. It is the default when no other models are configured. For a local bot, select the same model, set the job, folders and policy, then send a message or run a routine. The first available folder is the working directory. Additional bot folders are writable in Auto mode. A bot with no extra folders uses its own folder.

Werk starts a hidden App Server over stdio per turn and checks for ChatGPT authentication. API key environment variables are removed. The model still requires an online ChatGPT account and consumes plan usage. No Werk cloud machine is used. Werk keeps the conversation and supplies up to 24 earlier messages with a 64,000 character text budget to each ephemeral thread.

Via the paperclip or paste, attach images (PNG, JPEG, GIF, WebP) or files. Images go to the model. Other files are copied from Werk storage to a temporary directory for Codex to read with its local tools. The copies are removed after the turn. Reading formats like PDF or Office depends on available local tools. File contents read by Codex may be sent to the model. Werk's attachment limits apply.

Read-only and Ask use the read-only Codex sandbox. Auto and Yolo use workspace-write. Escalation and sandbox network access are disabled. The adapter turns off Codex apps, plugins, web search and configured MCP servers. Werk tool calls, inter-bot delegation, interactive approvals, cloud projects and orchestrator threads are outside this adapter.

For the opt-in live test from packages/host, set WERK_LIVE_CODEX=1 and run `node --import tsx --import ./raw-loader.mjs --test test/codex-chat.test.ts`. It uses a temporary project to exercise edits, a bot with CSV and PNG attachments, a manual routine run and a read-only bot.
