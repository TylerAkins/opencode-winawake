# opencode-winawake

`opencode-winawake` is a minimal Windows-only OpenCode v2 plugin that prevents the system from sleeping while OpenCode sessions are actively working.

It uses the Windows `SetThreadExecutionState` API to keep the system awake. It does not keep the display on, and it does not block normal screen lock behavior.

## How it works

- Listens to OpenCode session events (`session.execution.*`, `session.idle`, `session.deleted`, `location.shutdown`).
- Tracks active sessions with a per-session counter.
- Enables a system keep-awake request when the first session starts working.
- Releases the request when all sessions are idle, deleted, or the location shuts down.
- Runs the keep-awake call in a small hidden PowerShell process so the request is tied to a dedicated process that exits on cleanup.
- If the OpenCode process exits unexpectedly, the helper process stops when it sees the parent process is gone.

The plugin sets `ES_SYSTEM_REQUIRED | ES_CONTINUOUS` only. It does not set `ES_DISPLAY_REQUIRED`.

## Requirements

- Windows
- OpenCode v2 (plugin API with `ctx.event.subscribe`)
- PowerShell (`powershell.exe`) available on PATH
- Node.js LTS (for running tests locally), installed via [mise](https://mise.jdx.dev) (`mise install`) or any Node manager
- Go (latest stable, for the `go test ./...` checks in Verification below), installed globally and available on PATH

## Installation

<details>
<summary>Console (global)</summary>

Install from GitHub with the OpenCode CLI:

```powershell
opencode plugin add github:TylerAkins/opencode-winawake
opencode service restart
```

This works for every project. To update later, run `opencode plugin update`.
</details>

<details>
<summary>Manual (project-local)</summary>

1. Clone or copy this repository to a local directory.
2. Add the plugin directory to your OpenCode config (`opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "C:/path/to/opencode-winawake"
  ]
}
```

Or place the plugin under a discovered `.opencode/plugins/` directory.
</details>

After updating config, OpenCode reloads watched config automatically. If needed, restart OpenCode.

## Usage

No configuration is required.

When an OpenCode session starts work, Windows sleep is prevented. When no sessions are active, the plugin releases the keep-awake request.

## Verification

Install Node.js with [mise](https://mise.jdx.dev):

```powershell
mise install
```

Install Go separately with your preferred method and make sure `go` is on PATH.

Run the automated checks:

```powershell
go test ./...
mise x -- node --test
```

Node-based unit tests are included for the event/controller logic (`node --test`). CI runs them on Windows.

Manual smoke check on Windows:

1. Start OpenCode with the plugin enabled.
2. Run a task that keeps a session active.
3. Confirm the machine does not enter sleep while the session is working.
4. Confirm the display can still turn off and the machine can lock normally.
5. Let the session finish (or exit OpenCode) and confirm normal sleep behavior returns.

## Troubleshooting

- **Plugin has no effect:** Confirm you are on Windows and OpenCode v2, and that the plugin is installed. Console installs show in `opencode plugin list`; manual installs need their path in `opencode.jsonc`.
- **Sleep still happens:** Some systems ignore sleep prevention due to Group Policy, power plan settings, or a forced sleep/hibernate policy. Also check that no other management tool is overriding power settings.
- **Display turns off:** This is expected. The plugin prevents system sleep only.
- **Machine stays awake:** Make sure the session actually finished. If the issue persists, remove the plugin and restart OpenCode. The helper process also exits automatically when the OpenCode process exits. If OpenCode was killed, you can also stop the hidden `powershell.exe` helper directly; the keep-awake request clears with it.
- **PowerShell execution policy errors:** The plugin launches PowerShell with `-ExecutionPolicy Bypass` for its own helper process only.

## Limitations

- Windows only. On other platforms the plugin does nothing.
- Prevents system sleep, not hibernation policies enforced by the OS or administrator settings.
- Uses a PowerShell helper process because the OpenCode plugin runtime is JavaScript.
- Holder identity is parent PID plus `Process.StartTime` captured inside the helper at startup and rechecked every 5 seconds. Tail risk: if OpenCode exits and Windows reuses its PID before the helper first runs `Get-Process`, the helper may track the wrong process and hold `ES_SYSTEM_REQUIRED` until that PID exits. Accepted because it needs an exact PID collision inside holder startup; normal shutdown still kills the holder via cleanup.
