# Repository layout

This document tells you where the configuration files and source folders are. Update it when you move a file.

## Files in `config/`

| File | Used by | How the tool finds the file |
|---|---|---|
| `vite.config.ts` | Vite | The `--config` flag in `package.json` and `scripts/dev-profile.mjs` |
| `vite.config.verify.ts` | `npm test` | The `test:serial` script in `package.json` |
| `electron-builder.config.mjs` | electron-builder | The `--config` flag in the `desktop:dist*` scripts |
| `.oxlintrc.json` | oxlint | The `-c` flag in the `lint` script |

- `vite.config.ts` imports modules from `server/`. If you move `server/`, change these imports.
- `desktop/update-packaging.verify.ts` examines the location of the electron-builder file.
- The `lint` script ignores `public/mediapipe/` and `public/models/`. Keep these patterns in the script, because oxlint does not accept `..` in its configuration file.

## Files in the root folder

| File or folder | Why it is in the root folder |
|---|---|
| `package.json`, `package-lock.json` | npm requires this location. |
| `tsconfig.json`, `tsconfig.app.json`, `tsconfig.node.json` | The paths in these files start from the root folder. |
| `.env.example` | It is the example for `.env.local`, which must be in the root folder. |
| `.nvmrc` | Node version managers read this location. |
| `.mcp.json` | MCP clients find the local endpoint here. |
| `index.html` | Vite starts from this file. |
| `Dockerfile`, `docker-compose.yml` | Docker Compose reads this location. |
| `README.md`, `CHANGELOG.md`, `LICENSE` | GitHub shows these files. |
| `FAL.md` | It gives the instructions for the Fal.ai provider. |
| `MACOS-RENDER-TUNING.md` | It gives the results of a render worker test. |
| `AGENTS.md`, `CLAUDE.md`, `project-adapter.md` | Coding agents read these rules. |
| `assets/` | It contains the static product files. |

## Source folders

| Folder | Contents |
|---|---|
| `src/` | Editor interface, agent, media, and project storage in the browser |
| `server/` | Server plugins, storage, connectors, and MCP endpoint |
| `desktop/` | Electron main process, workers, and package tools |
| `cli/` | `occ` command |
| `shared/` | Code that two or more parts use |
| `remotion/` | Render program |
| `scripts/` | Development and test scripts |
| `docker/` | Start script for the container |
| `skills/` | Skill for external agents |
| `memory/` | Permanent technical notes for coding agents |
| `public/` | Interface fonts, speech models, downloaded files, and uploaded media |
| `.github/` | GitHub workflows and issue forms |

## Documents

- User documents are in `README.md`, `FAL.md`, `MACOS-RENDER-TUNING.md`, `desktop/VST3.md`, `assets/README.md`, and this file.
- Write user documents in English. Obey the rules of ASD-STE100 Simplified Technical English.
- Git ignores the `docs/` folder. Use this folder only for private notes.
