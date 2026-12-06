# `@prismux/plugin-composer-mascots`

Official Harness-aware pixel AI companion mascot pack for the Prismux Chat Composer roof slot.

## Key Principles

- **Strictly Harness-Driven by Default**: Automatically switches companions when switching Harness (`Claude Code`, `Antigravity`, `Codex`, `DSH`, `Pi`, `ZCode`, `Qoder`, `Grok Build`, `MiniMax`) and never changes when switching underlying models under the same Harness.
- **Right-Click Companion Picker (Secondary Override)**: Right-click the mascot to preview or pin any of the 9 bundled companions (even if a Harness is not installed locally), with one-click `Auto · Follow Harness` reset.
- **Peek-First Posture & 0-FPS Suspension**: Quietly peeks along the top border of the composer while idle/typing, pops up smoothly on working/waiting/celebrate/error/pet, and suspends to 0 FPS when sleeping, hidden, unfocused, or under `prefers-reduced-motion`.
- **Zero Token Overhead**: `modelVisible: false`, zero prompt injection, zero external network requests.

## Bundled Atlases (9/9 Ready)

| Canonical Harness ID | Display Name | Atlas (`320x720`, 4x9, `80x80`/frame) |
| -------------------- | ------------ | ------------------------------------- |
| `claude-code`        | Claude Code  | `assets/atlases/claude-code.png`      |
| `antigravity`        | Antigravity  | `assets/atlases/antigravity.png`      |
| `codex`              | Codex        | `assets/atlases/codex.png`            |
| `dsh`                | DSH          | `assets/atlases/dsh.png`              |
| `pi`                 | Pi           | `assets/atlases/pi.png`               |
| `zcode`              | ZCode        | `assets/atlases/zcode.png`            |
| `qoder`              | Qoder        | `assets/atlases/qoder.png`            |
| `grokbuild`          | Grok Build   | `assets/atlases/grokbuild.png`        |
| `minimax`            | MiniMax      | `assets/atlases/minimax.png`          |
