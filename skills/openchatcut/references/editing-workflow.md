# Edit an OpenChatCut project

## Start with current state

1. Call `openchatcut_status`.
2. Call `list_projects` when the project is not already identified.
3. Call `target_project` with the selected project ID.
4. When specialized guidance applies, call `load_skill`; it requires no edit
   session or `editSessionId`.
5. Call `begin_edit_session` and keep the returned `editSessionId`.
6. Call `read_project` with that session ID before the first mutation.

Use `approvalMode: "manual"` by default. Use `"auto"` only when the user asks
for an unattended, atomic application.

## Load specialized guidance

Call `load_skill` after targeting the project and before specialized work. Common skill names include:

- `talking-head-guide`
- `transcription`
- `create-motion-graphics`
- `image-gen`
- `video-gen`
- `voice`
- `music`
- `shader-gen`
- `export`
- `verification`

Treat the live `load_skill` tool description as the current catalog. If a
loaded skill lists support files, request the relevant one with its `file`
argument.

## Apply edits

- Use IDs returned by `read_project`, discovery tools, or prior receipts.
- Keep every editor call in the same edit session.
- Re-read the project after a failed mutation or when the timeline may be
  stale.
- Use `view_timeline_frames` (composed timeline stills, including uncommitted
  draft edits) and `view_asset_frames` (source media contact sheet) to inspect
  frames as MCP image blocks—both work in browser and offline/headless MCP
  sessions. Use `inspect_color` or the verification skill when a browser editor
  is connected.
- Keep generation and other immediate side effects outside a proposal unless
  the exposed tool explicitly supports the draft session.
- A new project has V1 only. Pass `createTrackIfMissing: true` on `edit_item`
  (whole batch or one `adds` entry) or `add_audio` to auto-create A1, A2, V2,
  etc. in the same atomic step, or create tracks explicitly with `edit_track`
  `action: "create"`, `json: {"trackType":"audio"}`.
- To swap a clip's media in place without creating a new project, use
  `edit_item` `updates: [{ operation: "relink_media", itemId, assetId }]` (or
  `src`). It keeps the clip's track, start, and duration and rejects shorter
  video/audio replacements unless `allowShorter: true` is passed.
- To reset a timeline in place without creating a new project, call
  `clear_timeline`.
- A tool call can succeed at the transport level and still fail: check
  `outcome`, `ok`, and `error` in every result before continuing.

## Split-screen layouts and per-clip crops

- Use `apply_layout` (`2up-vertical`, `2up-horizontal`, `3up-horizontal`,
  `grid-4`, `pip`, `full`) in both browser and offline/draft MCP sessions to
  arrange overlapping visual clips into named slots in one undoable step.
- Every clip has its own independent `edit_item` `transform` (`crop` /
  `flexCrop`, `scale`, `scaleX`, `scaleY`, `x`, `y`, `rotation`, `opacity`,
  `borderRadius`), even when two clips reference the same source asset (for
  example, stacking a facecam crop and a gameplay crop from one recording).
- `transform.crop` insets (`left`, `right`, `top`, `bottom`) are in
  **canvas/composition pixels**, not raw source pixels. On timelines using
  `fit: "cover"` (or scaled clips), crop slices the fitted canvas layer—so
  verify framing with `view_timeline_frames` after layout or crop changes.
- `transform.fit` (`"contain"` | `"cover"`) overrides the timeline fit for one
  clip. `transform.sourceCrop` `{x,y,width,height}` crops in **source-media
  pixels** and combines with `transform.crop`; it does not enlarge the region.
- Animate a crop with `keyframes` `cropLeft`/`cropTop`/`cropRight`/`cropBottom`
  (values are 0..0.99 canvas fractions, not pixels).
- `auto_reframe` follows the subject when the canvas aspect differs from the
  source; `track_subject` pins an overlay to a region or stabilizes a clip.
  Both work in browser and offline sessions. Offline, `auto_reframe` has no face
  detection and follows the most detailed region, so check the framing.

## Review and finish

1. Call `review_edit_session` after all draft edits are ready.
2. For manual mode, tell the user the proposal is ready inside OpenChatCut.
3. Poll `get_edit_session` when the client needs the final state.
4. Report completion only when the status is `applied`.
5. If the status is `rejected` or `discarded`, report that exact result.

Applied operations form one atomic undo step.

## Export

- Call `export_video` with a short `timeoutSeconds`, then call it again with
  the returned `renderId` until `status` is `completed`. Never start a second
  render for the same timeline.
- `name` is a label. The file is at the returned `filePath`. To rename an
  existing export label without re-rendering, call `export_video` with both
  `renderId` and `name`.
- Multiple exports queue automatically in the app. Polling and `list: true`
  report `queuePosition` and `queuedSeconds` while queued, and `elapsedSeconds`
  plus steady-state `estimatedRemainingSeconds` while running.
- If the response or `renderId` is lost, call `export_video` with
  `list: true` to find the finished file.
- Responses may arrive as `text/event-stream`. Lines starting with `:` are
  keepalive comments; skip them and parse only `data:` lines.
