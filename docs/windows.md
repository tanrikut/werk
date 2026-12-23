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

Read-only and Ask use the read-only Codex sandbox. Auto and Yolo use workspace-write. Escalation and sandbox network access are disabled. The adapter turns off Codex apps, plugins, web search and MCP servers inherited from the Codex CLI. It uses the experimental dynamic tools feature of App Server. Cloud projects, orchestrator threads and Codex sandbox escalation remain out of scope.

## Delegate to a bot and use MCP

Configure MCP connections in Werk and select the allowed connections and access level on each bot. For example, give a pricing bot access to a local rate lookup and ask a sales bot to request a quote from it. The sales bot calls `message_bot` and ends its turn. Werk starts the pricing bot in its own conversation and delivers its final answer to the sales bot as a follow-up turn.

### Send a file to another local bot

Ask the bot to attach the file to its request. For example, “Create invoice.csv, attach it to a message to InvoiceAudit, and ask for a written review.” The bot calls `message_bot` with `attachments: ["invoice.csv"]`. Paths are relative to its first workspace folder. Absolute paths must be inside its own mounts. To forward a file from the incoming message, use `attachments: ["attachment:invoice.csv"]`.

For a file response the reviewer calls `message_bot` with the requesting bot, a message, `answering: true` and `attachments: ["review.json"]`. A successful file reply replaces the automatic text reply. The recipient gets independent copies, including when delivery is queued. No shared folder is needed. Select up to 10 uniquely named files totaling at most 20 MB per handoff. Image processing follows Werk's normal attachment rules.

Codex can use Werk's `find_tools` and `call_tool` catalog, including `werk_mcp` in the `werk` namespace, and the bot and board tools when offered by Werk. The existing Werk tool runner validates calls, records events and enforces the session's normal approval and MCP access rules. Werk runs MCP servers independently of the Codex shell sandbox. Only connect trusted servers. A pending Codex tool request expires after 15 minutes. Restarting the app ends the live request.

For the opt-in live test from packages/host, set WERK_LIVE_CODEX=1 and run `node --import tsx --import ./raw-loader.mjs --test test/codex-chat.test.ts`. It uses a temporary project to exercise edits, a bot with CSV and PNG attachments, a manual routine run, a read-only bot and a two-bot price quote using a local stdio MCP fixture. The fixture runs only in the test profile. To run the two-way file review test with the same settings, use `test/bot-files.test.ts`.
