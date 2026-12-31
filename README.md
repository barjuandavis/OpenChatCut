# OpenChatCut (personal fork)

OpenChatCut is a video editor that runs on your computer. You edit clips on a multitrack timeline by hand, or you tell an AI agent to edit them.

This repository, `barjuandavis/OpenChatCut`, is an independent personal fork. It is different from the original OpenChatCut in many functions. It does not check the original project for updates.

> [!NOTE]
> The text in this repository's user documents obeys the rules of ASD-STE100 Simplified Technical English.

## Contents

- [Differences from original OpenChatCut](#differences-from-original-openchatcut)
- [Functions](#functions)
- [Requirements](#requirements)
- [Start the editor from source](#start-the-editor-from-source)
- [Build the Windows application](#build-the-windows-application)
- [Run with Docker](#run-with-docker)
- [Connect an AI agent to the editor](#connect-an-ai-agent-to-the-editor)
- [Connect an external agent with MCP](#connect-an-external-agent-with-mcp)
- [Use the occ command line](#use-the-occ-command-line)
- [Export a project](#export-a-project)
- [Find performance problems](#find-performance-problems)
- [Data and security](#data-and-security)
- [Development](#development)
- [License](#license)

## Differences from original OpenChatCut

This fork adds, changes, and removes functions relative to the original OpenChatCut repository.

| Area | Difference in this fork |
|---|---|
| Agent providers | Removes Anthropic and Gemini API-key inputs from **Agent Model**. Uses the official local Claude SDK and `agy acp --stdio --sandbox` with local sign-in. |
| Gemini API key | Keeps `GEMINI_API_KEY` only for media generation, voice generation, and Gemini cloud transcription. |
| CLI connectors | Supports Codex CLI 0.180 and later, Antigravity `agy` prompt routing with fail-closed tool guards, and 2-second stream flushes on all CLI connectors. |
| Video export | Adds direct FFmpeg hardware export for H.264, H.265 (HEVC), and AV1, overlay-only graphic rendering, and save-dialog cancel recovery. |
| Motion graphics | Adds a declarative HTML, CSS, and Anime.js graphic engine with Inspector controls and revision-checked MCP tools (`create_graphic`, `inspect_graphic`, `edit_graphic`). |
| Cloud transcription | Adds Google Gemini cloud transcription with word timing and speaker labels for recordings up to 15 minutes. |
| Timeline snapping | Adds ruler playhead snapping with hysteresis and velocity-gated pointer-guide snapping. |
| Audio normalization | Keeps **Normalize audio** enabled when you trim, extend, move, or retime a clip, and renders the updated audio in the background. |
| Large projects and performance | Adds an always-on session profiler (`occ perf`, `Ctrl+Shift+M`), fast JSON-text project-store IPC, and multi-part server-run drafts for projects over 8 MiB. |
| Fork policy and docs | Removes upstream update checks, upstream links, sponsor spots, and `README_ZH.md`. Uses English-first documentation in ASD-STE100. |

## Functions

### Timeline

| Function | Description |
|---|---|
| Edit modes | Select (`V`), trim (`N`), slip (`U`), blade (`B`), and pen (`P`). |
| Ripple edit | Closes the gap when you trim or remove a clip. |
| Rate stretch | Changes the clip speed to agree with a new clip length. |
| Snap | Moves the playhead and clips to clip edges and markers. Hold `Alt` to bypass the snap. |
| Pointer guide | Snaps to an edge only when the pointer moves slowly. |
| Select forward or backward | `]` selects all clips at or after the selected clip. `[` selects all clips at or before it. |
| Magnetise clips | Closes all gaps on a track and keeps them closed. |
| Keyframes and markers | Animate clip properties and mark points in time. |
| Effects | WebGL effects, transitions, zooms, LUTs, and custom shaders. |
| Auto-reframe | Moves the frame to keep the subject in view. |
| Motion tracking | Follows a subject in the video. |
| Multicam | Synchronizes camera angles by source timecode, capture clock, or audio. |
| Review comments | Attach comments to a frame or to an area of the picture. |

Press `Ctrl+Alt+K` to see all keyboard shortcuts. On macOS, press `Cmd+Alt+K`.

### Media

| Function | Description |
|---|---|
| Import | Imports files and folders into the media pool. |
| Folder watch | Imports new files from a folder automatically. This function is available only in the desktop application. |
| Phone upload | Shows a QR code. A phone on the same network can then upload files. |
| Timeline import | Imports FCPXML and EDL files. |
| Stock media | Searches Pexels, Pixabay, Unsplash, and Freesound. Each service must have an API key. |

### Audio and speech

| Function | Description |
|---|---|
| Transcription on your computer | Uses Whisper models. The sizes are Tiny, Base, Small, Medium, and Large v3 Turbo. |
| Cloud transcription | Uses AssemblyAI, OpenAI, Mistral, Deepgram, Groq, ElevenLabs, Cartesia, or Google Gemini. |
| Text-based edit | Removes a part of the clip when you delete its words from the transcript. |
| Captions | Makes captions from the transcript, with styles, translation, and SRT export. |
| Normalize audio | Compresses the clip audio and sets its peak to −1 dBFS. |
| Voice isolation | Decreases background noise around a voice. |
| Voice cleanup | Has two controls: **Echo reduction** and **Enhance voice**. |
| Auto duck | Decreases the volume of one track when a voice plays on a different track. |
| Voiceover | Records narration from the playhead position. You can record many takes. |
| VST3 effects | Applies installed VST3 effects on Windows x64. Refer to [VST3 effects](desktop/VST3.md). |
| Text to speech | Uses a cloud provider, for example Doubao, Google Gemini, ElevenLabs, or OpenAI. |

**Normalize audio** stays on when you trim, extend, or change the speed of a clip. The editor then renders the audio again in the background.

Gemini gives speaker labels only for recordings of 15 minutes or less.

### Motion graphics

A graphic contains HTML, CSS, editable fields, and Anime.js animation tracks. It cannot contain JavaScript.

- Change the text, styles, and timing of a graphic in the Inspector.
- An agent uses `create_graphic`, `inspect_graphic`, and `edit_graphic` to work on the same graphic.
- `edit_graphic` compares revision numbers. It rejects a change that uses an old revision.
- When an agent changes a graphic, the editor keeps your manual changes if they are still applicable.

### Media generation

Agents can make images, video, speech, music, and sound effects. Set the providers in **Settings → AI Generation**. Refer to [Fal.ai generation](FAL.md) for one provider that makes images and video.

## Requirements

| Item | Requirement |
|---|---|
| Node.js | `>=24.22.1 <25`. The file `.nvmrc` gives the version `24.22.1`. |
| Package manager | npm |
| Docker (optional) | Docker Compose 2.24 or later |
| Python (optional) | Python 3.13, 64-bit, for VST3 effects |

The `bash` commands in this document are for a POSIX shell, for example Git Bash on Windows.

You can edit and export a project without an API key. A cloud function must have an API key or a subscription for its provider.

## Start the editor from source

1. Clone the repository.

   ```bash
   git clone https://github.com/barjuandavis/OpenChatCut.git
   cd OpenChatCut
   ```

2. Install the dependencies.

   ```bash
   npm ci
   ```

3. Start the development server.

   ```bash
   npm run dev
   ```

4. Open `http://localhost:5199` in a browser on the same computer.

On Linux x64, `npm ci` also downloads a large CUDA package. To prevent this download, run `ONNXRUNTIME_NODE_INSTALL=skip npm ci`.

The browser must have a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts). The editor does not open from a different computer through plain HTTP.

To start the desktop application from source, run this command:

```bash
npm run desktop:dev
```

### Set the API keys

1. Open **Settings** in the editor.
2. Select a provider.
3. Type the API key.
4. Click **Save**.

As an alternative, you can put the keys in a file before the first start. Copy `.env.example` to `.env.local` and type the keys in that file.

### Set the environment variables

The file `.env.example` shows the available variables. The method to set a variable is different for each type of start:

| Type of start | Method |
|---|---|
| `npm run dev` or `npm run desktop:dev` | Set the variable in the shell before you start the program. |
| Windows application | Put the variable in `%APPDATA%\OpenChatCut\.env.local`. |
| Docker | Put the variable in `.env.local` in the root folder of the repository. |

After you save a setting in the editor, a development profile does not read `.env.local`. It reads its own `settings.env` file.

### Development profiles

Each checkout has its own data profile. The profiles are in `~/.openchatcut/dev-profiles/`. The commands `npm run dev` and `npm run desktop:dev` use the profile of the current checkout.

Use `npm run dev:shared` only if you must use the shared data folder.

## Build the Windows application

Do these steps in PowerShell on Windows x64.

1. Make sure that Node.js 24.22.1 is active.

   ```powershell
   node --version
   ```

2. Install the dependencies.

   ```powershell
   $env:ONNXRUNTIME_NODE_INSTALL = 'skip'
   npm ci
   ```

3. Download the browser that Remotion uses.

   ```powershell
   node -e "import('@remotion/renderer').then(m => m.ensureBrowser())"
   ```

4. Build the application.

   ```powershell
   npm run desktop:dist:win
   ```

The build makes these files:

| File | Description |
|---|---|
| `release/OpenChatCut-<version>-x64.exe` | Installer |
| `release/win-unpacked/OpenChatCut.exe` | Application that does not need installation |

The build does not sign the installer if you do not supply a certificate. Windows SmartScreen can then show a warning.

`package.json` also has the scripts `desktop:dist` (macOS arm64), `desktop:dist:mac-x64`, and `desktop:dist:linux`.

## Run with Docker

1. Clone the repository.
2. Build and start the container.

   ```bash
   docker compose up -d --build
   ```

3. Open `http://localhost:5199` on the same computer.

| Task | Command |
|---|---|
| Show the server log | `docker compose logs -f` |
| Stop the container and keep the data | `docker compose down` |
| Use host port 8080 | `OPENCHATCUT_HOST_PORT=8080 docker compose up -d` |

> [!CAUTION]
> The command `docker compose down -v` deletes the data volume. All projects and media in the volume are then lost.

> [!WARNING]
> Do not publish the port on `0.0.0.0` or on a network address. The editor trusts all requests that it receives through this port.

To make a backup of the data volume, run this command:

```bash
docker run --rm -v openchatcut_openchatcut-data:/data -v "$PWD":/backup busybox tar czf /backup/openchatcut-data.tgz -C /data .
```

These limits apply to the container:

- The container renders and encodes on the CPU.
- The container does not include Claude Code, the Codex CLI, the Antigravity CLI, or the Copilot CLI. Use an API provider.
- An agent can import host files only from a mounted folder. Set the volume and `AGENT_IMPORT_ROOTS` in [`docker-compose.yml`](docker-compose.yml).

## Connect an AI agent to the editor

The built-in agent uses a connector or an API provider. A connector uses an official local CLI or SDK and your subscription. An API provider uses an API key.

### Connectors

| Connector | Requirement | Sign-in command |
|---|---|---|
| Anthropic Claude (Agent SDK) | Included `@anthropic-ai/claude-agent-sdk`, or Claude Code 2.1.326 or later | `claude auth login` |
| OpenAI · Codex | Codex CLI 0.146.0 or later | Use the sign-in control in **Settings** |
| Google · Antigravity | Antigravity CLI (`agy`) | `agy acp --login` |
| GitHub Copilot | Copilot CLI 1.0.0 or later | `copilot login` |

To set up a connector, do these steps:

1. Install the CLI if the connector requires it.
2. Sign in to the CLI.
3. Open **Settings → Agent Model → Agent Brain**.
4. Select the connector.
5. Load the models.
6. Select a model.
7. Click **Save**.

If the editor does not find a CLI, set the applicable environment variable to its full path:

- `OPENCHATCUT_CLAUDE_CODE_PATH`. On Windows, this path must be an `.exe` file.
- `OPENCHATCUT_CODEX_PATH`. Set this variable in the operating system, not in `.env.local`.
- `OPENCHATCUT_AGY_PATH`
- `OPENCHATCUT_COPILOT_PATH`. Set this variable in the operating system, not in `.env.local`.

### Rules for Claude and Google accounts

- The official CLI controls the sign-in and the credentials.
- OpenChatCut does not collect, store, show, or send Anthropic or Google OAuth tokens or cookies.
- Claude and Gemini agent models do not accept an API key in this fork.
- `GEMINI_API_KEY` is only for media generation, speech, and cloud transcription.
- The Antigravity connector starts `agy acp --stdio --sandbox` in a temporary folder.
- These two connectors are for local use by one person.
- The agent edits the project only through the OpenChatCut tools. OpenChatCut rejects permission requests for other tools.

### API providers

You can use an API key for OpenAI, Kimi, Qwen, GLM, DeepSeek, MiniMax, Mistral, xAI Grok, OpenRouter, and other providers. **Settings** shows the full list.

You can also use a local server through Ollama or LM Studio. For a different compatible service, select **OpenAI** and change the API URL.

### Approval modes

| Mode | Result |
|---|---|
| Ask | The agent makes a proposal. You apply or reject the timeline changes. |
| YOLO | The editor applies the timeline changes automatically. |

You can undo the timeline changes in the two modes. Tools that do not change the timeline run immediately in the two modes.

### Local files

The desktop application lets an agent browse and import local media. To limit the access, set `AGENT_IMPORT_ROOTS` to a list of folders with commas between them. In a browser session, the agent cannot use local files until you set this variable.

### Web search

Web search uses Firecrawl, which must have an API key. To search without a key, select **Parallel** or **Keenable** in **Settings → Power Tools → Web Scraping**. The provider receives your search text and page addresses.

## Connect an external agent with MCP

An external agent can edit a project through this Streamable HTTP endpoint:

```text
http://localhost:5199/api/external-mcp/mcp
```

The desktop application can use a different port if port 5199 is not available. The **External agents (MCP)** window shows the correct address.

### Connect with the editor

1. Start OpenChatCut.
2. Click **External agents (MCP)** in the top bar.
3. Click **Connect** for your client.
4. Start the client again.

The **Connect** control is available for Claude Code, Codex, Cursor, Antigravity, and Qoder. For Qwen Work, click **Copy config** and paste the text into the client.

### Connect with a command

The endpoint always requires a bearer token. The **External agents (MCP)** window gives you the token. To set your own token, use the variable `OPENCHATCUT_MCP_TOKEN`.

For Claude Code, run this command:

```bash
claude mcp add --transport http \
  -H "Authorization: Bearer <token>" \
  openchatcut http://localhost:5199/api/external-mcp/mcp
```

For Codex, run these commands:

```bash
export OPENCHATCUT_MCP_TOKEN='<token>'
codex mcp add openchatcut \
  --url http://localhost:5199/api/external-mcp/mcp \
  --bearer-token-env-var OPENCHATCUT_MCP_TOKEN
```

### Install the router skill

The folder [`skills/openchatcut/`](skills/openchatcut/SKILL.md) contains a skill that tells an external agent how to use the tools.

```bash
npx skills add barjuandavis/OpenChatCut --skill openchatcut
```

### Edit sessions

An external agent does these steps for each change:

1. Call `begin_edit_session`.
2. Send the `editSessionId` with each project tool.
3. Call `review_edit_session` when the draft is complete.
4. Call `get_edit_session` to read the status. The status `applied` shows that the change is in the project.

| Condition | Approval mode |
|---|---|
| The project is open in the editor | `manual` or `auto`. In `manual` mode, you approve the draft in the editor. |
| The project is not open (offline) | `auto` only |

Offline sessions can edit the timeline, make graphics, edit captions, and export video. The editor must be open for `load_skill` and `transcribe_track`.

### Custom skills

To add a skill, put its file in this location:

```text
~/.openchatcut/skills/<name>/SKILL.md
```

## Use the occ command line

The `occ` command reads and changes projects when the application does not operate.

To use it from the source folder, put `--` before the arguments:

```bash
npm run occ -- project list
```

To install the `occ` command, run these commands:

```bash
npm run build:cli
npm link
```

| Command | Function |
|---|---|
| `occ project list`, `show`, `new` | Lists, shows, or makes projects |
| `occ timeline show`, `items` | Shows the timeline or its clips |
| `occ item move`, `trim`, `split`, `rm`, `dup` | Changes one clip |
| `occ media ls` | Lists the media in a project |
| `occ render --out <file>` | Renders a project to a file |
| `occ export jianying` | Makes a JianYing or CapCut draft |
| `occ tools ls`, `call` | Lists or calls the agent tools |
| `occ edit --ops '<json>'` | Does two or more tool operations as one change |
| `occ perf sessions`, `summary`, `window`, `export-trace` | Reads performance data |
| `occ where` | Shows the data folder that the command uses |

The `item`, `edit`, and `tools call` commands do not save a change unless you add `--apply`. Each saved change makes a version that you can restore in the editor.

Examples:

```bash
occ item split <clip> --at 4s --apply
occ render --out cut.mp4 --resolution 1080p --codec h265
```

Use `--project <id|prefix|name>` to select a project. Without this flag, `occ` uses the project with the most recent change. Run `occ --help` for all flags.

## Export a project

| Output | Formats |
|---|---|
| Video | MP4 (H.264, H.265, AV1), VP8, ProRes |
| Audio | MP3, WAV |
| Captions | SRT |
| Timeline | FCPXML, JianYing or CapCut draft |

JianYing 6.0 and later cannot open these drafts. Use JianYing 5.9.0 or earlier, or CapCut.

### Hardware encoders

The editor tests the hardware encoders and uses one that operates correctly. If no hardware encoder operates, it uses a software encoder.

| Hardware | H.264 | H.265 | AV1 |
|---|:---:|:---:|:---:|
| AMD AMF | Yes | Yes | Yes |
| NVIDIA NVENC | Yes | Yes | Yes |
| Intel QSV | Yes | Yes | Yes |
| Linux VA-API | Yes | Yes | Yes |
| Apple VideoToolbox | Yes | Yes | No |

### Render methods

The editor selects the render method automatically:

1. For a simple timeline, FFmpeg renders the video directly.
2. If moving graphics use a small part of the timeline, Chromium renders only the graphics as PNG frames. FFmpeg then adds them to the video.
3. For all other timelines, Remotion renders each frame.

If you cancel a save, the editor keeps the rendered file. Click **Save again** to save the file without a new render.

### Export settings

You can control the export with these environment variables. Refer to [Set the environment variables](#set-the-environment-variables).

| Variable | Function |
|---|---|
| `OPENCHATCUT_RENDER_CONCURRENCY` | Sets the number of render workers, for example `4` or `75%`. |
| `OPENCHATCUT_MAX_ACTIVE_EXPORTS` | Sets the number of exports at the same time. The default is 1 and the maximum is 4. |
| `OPENCHATCUT_DISABLE_HARDWARE_ENCODING` | Set to `1` to use software encoders only. |

More render workers do not always make an export faster. To find the best value, export the same part of the timeline with different values. Compare the times. Refer to the [render worker test](MACOS-RENDER-TUNING.md) for an example.

## Find performance problems

The editor records performance data in each session. It keeps the data in the `profiles` folder of the data folder.

1. Press `Ctrl+Shift+M` immediately after the editor becomes slow. On macOS, press `Cmd+Shift+M`.
2. Open **Settings → Performance**.
3. Examine the lag bookmarks and the worst stalls.

You can also read the data with these commands:

```bash
occ perf sessions
occ perf summary
occ perf window
```

Without `--session`, `occ perf` uses the most recent session. External agents can call the tool `get_performance_profile`.

If the preview is not smooth, set **Preview quality** to **Smooth**. This setting does not change the export quality.

## Data and security

- The default data folder is `~/.openchatcut`. You can change it in **Settings → Storage**.
- Projects, versions, and chats stay on your computer.
- Cloud functions send data to the provider that you select.
- Media can also go to Cloudflare R2 if you set all the R2 values.
- API keys stay on the local server. Do not put an API key in a variable that starts with `VITE_`.
- The MCP endpoint is for one user on one computer. Do not make it public.

## Development

### Source folders

| Folder | Contents |
|---|---|
| `src/` | Editor interface, timeline, agent tools, and captions |
| `server/` | Local server, connectors, MCP endpoint, media, and storage |
| `desktop/` | Electron application |
| `cli/` | `occ` command |
| `remotion/` | Render program |
| `shared/` | Code that two or more parts use |
| `skills/openchatcut/` | Router skill for external agents |

Refer to [Repository layout](config/README.md) for more data.

### Test a change

1. Set the Git hooks one time for each clone.

   ```bash
   git config core.hooksPath .githooks
   ```

2. Run the fast checks before each commit.

   ```bash
   npm run lint && npx tsc -b
   ```

3. Run the full checks before you open a pull request.

   ```bash
   npm test && npm run build
   ```

Add a `*.verify.*` file for new logic. Obey the rules in [`AGENTS.md`](AGENTS.md). Use [GitHub Issues](https://github.com/barjuandavis/OpenChatCut/issues) to report a problem. Refer to [`CHANGELOG.md`](CHANGELOG.md) for the changes in each version.

## License

This program is a modified version of OpenChatCut. Its license is the [GNU Affero General Public License, version 3 or later](LICENSE) (`AGPL-3.0-or-later`).

Other licenses apply to these parts:

- The built-in agent skills. Refer to the [attribution notice](src/agent/skills/NOTICE.md).
- The fonts. Refer to the [font licenses](assets/fonts/LICENSES.md).
- The npm packages, which include Remotion. Refer to the license of each package.
