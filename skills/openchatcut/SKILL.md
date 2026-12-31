---
name: openchatcut
description: Connect an MCP-capable coding agent to OpenChatCut and edit local video projects. Use when the user asks to install, connect, or set up OpenChatCut; inspect or edit an OpenChatCut project; work with its timeline, transcript, captions, media, generation, motion graphics, audio, color, or export tools; or recover from an OpenChatCut MCP error.
---

# OpenChatCut

OpenChatCut is a local-first, agent-native video editor. This skill is the
single external entry point; specialized editing guidance remains inside the
running editor and is loaded on demand with `load_skill`.

## Route the task

- Install, connect, or diagnose the MCP server: read
  `references/getting-started.md`.
- Inspect or modify a project: read `references/editing-workflow.md`.
- Recover from a failed tool call, stale session, missing editor, or a slow app:
  read `references/known-errors.md`.
- Generate assets with the optional Kling MCP server and import them:
  read `references/kling-mcp-assets.md`.

## Essentials

1. Start OpenChatCut before connecting. The default MCP endpoint is
   `http://localhost:5199/api/external-mcp/mcp`.
2. Call `openchatcut_status`, then `list_projects`. Select a project only when
   the user names it or the current context identifies it.
3. Call `load_skill` before specialized work. It is read-only and requires
   neither `begin_edit_session` nor `editSessionId`; available names and support
   files come from the live MCP tool description.
   With progressive exposure enabled, this call reveals the skill's referenced
   tools and emits `tools/list_changed`; refresh the list before continuing.
4. Before project reads or edits, call `begin_edit_session`. Keep its
   `editSessionId` and pass it to every draft-safe editor tool.
5. Set `reuseExisting: true` on `begin_edit_session` to reuse your active draft
   or adopt an unchanged orphan. Existing operations and approval mode are kept.
   If reuse is rejected, call `list_edit_sessions`. Use `recover_edit_session`
   only with a listed `recoveryActions` value; another online owner must finish
   or discard its own session.
6. Use `approvalMode: "manual"` unless the user explicitly asks for unattended
   application. In manual mode, the user approves the complete proposal in
   OpenChatCut. In auto mode, `review_edit_session` applies the complete draft.
7. Finish with `review_edit_session`. Report success only after
   `get_edit_session` returns `applied`.

## Native-first authoring & binding modes

- **Prefer native OpenChatCut features over pre-rendered MP4s:** author titles
  and cards with `edit_item` (`type: "text"` / `"solid"` / `"svg"` + keyframes),
  custom motion graphics with `create_graphic` / `inspect_graphic` /
  `edit_graphic` (`add_motion_graphic` for library templates), transitions/effects
  with `edit_item` / `manage_effects`, and editable subtitles with
  `edit_captions` (use `action: "import_srt"` when you already have
  timed cues or an SRT file, without needing `transcribe_track`).
- **Default to `create_graphic` for motion graphics:** the user can restyle and
  retime it by hand in the inspector, and you can revise it without losing those
  edits. Do not bake an MP4/WebM overlay or write JSX for it. Read "Motion
  graphics" in `references/editing-workflow.md` first.
  `create_motion_graphic_from_code` + `edit_asset` remain for existing JSX
  graphics and for what `create_graphic` cannot hold, such as images or video.
- **Offline vs browser binding:** when no editor tab is open for the project,
  MCP binds in `offline` mode (`approvalMode: "auto"` only; supports native
  timeline edits, `create_graphic`, `inspect_graphic`, `edit_graphic`,
  `create_motion_graphic_from_code`, `edit_asset`, `edit_captions` incl.
  `import_srt`, and `export_video`). Open the project in OpenChatCut
  (`bindingMode: "browser"`) when you need `load_skill`, `transcribe_track`,
  `manage_design_style`, saved caption presets, or manual approval.

## Skill version

`2026-09-04.1`

The OpenChatCut MCP server announces its required skill baseline. If the server
baseline is newer, run:

```bash
npx skills update openchatcut
```

Fallback command:

```bash
npx skills add barjuandavis/OpenChatCut --skill openchatcut
```
