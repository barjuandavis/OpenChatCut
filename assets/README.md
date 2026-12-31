# Product assets

This folder contains the static files that are part of the product. It does not contain media that a user imports or generates.

## Files that the server supplies

The server makes these files available from the root of the site. For example, `assets/fonts/` has the address `/fonts/`.

| Folder or file | Contents |
|---|---|
| `fonts/` | Fonts for text and captions |
| `thumbnails/` | Pictures for the motion graphics templates |
| `voice-samples/` | Samples of the text-to-speech voices |
| `sound-effects/` | Sound effects library |
| `audio/` | Example audio |
| `media/` | Example media |
| `luts/` | Color tables in the `.cube` format |
| `library-previews/` | Preview pictures for the library |
| `plugins/` | Index of the built-in plugins |
| `favicon.svg`, `icons.svg` | Site icons |

## Files that the source code imports

| Folder | Contents |
|---|---|
| `agent/` | Tool schemas for the agent. Run `npm run generate:server-tool-catalog` to make this file again. |
| `model-capabilities/` | Data about the AI models. Run `npm run update:model-capabilities` to update this file. |
| `templates/` | Motion graphics templates in the JSON format |
| `vendor-icons/` | Provider icons for the Settings window |

## Files for other uses

| Folder | Contents |
|---|---|
| `branding/` | Icon for the macOS application, and product pictures |
| `readme-pic/` | Pictures for documents. Only `CHANGELOG.md` uses a picture at this time. |

## Where to put a file

- Put a product file in `assets/`. Git keeps this file.
- Do not put user media in `assets/`. The default folder for uploads is `public/media/uploads/`, and Git ignores it.

The file `server/product-assets.ts` controls how the server supplies this folder. The export program also uses this folder.
