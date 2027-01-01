# Contributing

Thanks for your interest in improving `opencode-winawake`.

## Guidelines

- Keep changes small and focused.
- Preserve the plugin's minimal scope: prevent Windows system sleep while OpenCode sessions are working.
- Avoid adding configuration, UI, or nonessential dependencies unless clearly required.
- Add or update tests for behavior changes.
- Update documentation when behavior or setup changes.

## Development

Requirements:

- Windows for end-to-end manual verification
- Node.js LTS (for tests), installed via [mise](https://mise.jdx.dev) (`mise install`)
- Go (latest stable), installed globally and available on PATH, for the CI/tooling check used by this repository

Run tests:

```powershell
mise install
go test ./...
mise x -- node --test
```

`mise install` installs the Node.js LTS version pinned in `mise.toml`. Install Go separately with your preferred method.

`OPENCODE_WINAWAKE_PLATFORM=win32` is a test-only override so the subscribe
path runs on any OS. Production never sets it; platform support stays
Windows-only.

## Pull requests

- Describe the problem and the change.
- Include test results.
- Note any Windows-specific manual verification you performed.
- Keep commit messages clear and specific.

## Reporting issues

Please include:

- Windows version
- OpenCode version
- Plugin version
- Steps to reproduce
- Expected and actual behavior
- Relevant logs (redact sensitive information)
