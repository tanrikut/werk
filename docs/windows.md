# Windows x64 and Codex CLI

This fork runs the Electron desktop app and embedded PostgreSQL natively on Windows. No WSL distribution is required. The first launch may take a minute while the database initializes.

## Build

Use Node.js 24 and pnpm 12.4.2 from the repository root.

```powershell
npx --yes pnpm@12.4.2 install --frozen-lockfile
npx --yes pnpm@12.4.2 --filter @n8n-werk/desktop dist:win
```

The unsigned installer is under `apps/desktop/dist`. The Windows build uses the x64 binaries supplied by the locked packages, including node-pty. It keeps the app outside ASAR so the server can start the PostgreSQL executables from regular Windows paths. For development, run `npx --yes pnpm@12.4.2 desktop`.

## Start a Codex session

Sign in to Codex CLI. Open a local project in Werk, open the new tab page beside a thread and select **Start Codex**. For a project with several folders, select the entry for the intended folder.

Werk checks `WERK_CODEX_EXE`, the application's resources, the process PATH and the installed OpenAI.Codex Windows package for a native executable. If needed, set `WERK_CODEX_EXE` to the absolute path of a trusted `codex.exe` before launching Werk.

Use a current Codex CLI with `--no-daemon` support. The Codex tab starts an independent session and requests `--sandbox workspace-write --ask-for-approval on-request`. The CLI controls its own session and approvals. These settings apply only to this tab. Werk's built-in agent, ordinary terminals and bots run independently and do not inherit Codex isolation.
