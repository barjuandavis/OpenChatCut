# Fal.ai generation

Fal.ai is an optional provider for images and video. The local server sends the requests through the official `@fal-ai/client` package. You can use other providers at the same time.

Fal.ai sends the cost of each generation to your Fal.ai account.

## Set up Fal.ai

1. Start OpenChatCut.
2. Open **Settings → AI Generation → Image**.
3. Select **Fal.ai**.
4. Type your API key.
5. Select an image model.
6. Click **Save**.
7. Open **Settings → AI Generation → Video**.
8. Select **Fal.ai**.
9. Select a video model.
10. Click **Save**.

The same key is applicable to images and video. To use Fal.ai as the default provider, select it in the **Default vendor** list.

As an alternative, set these variables. Refer to [Set the environment variables](README.md#set-the-environment-variables).

| Variable | Function |
|---|---|
| `FAL_KEY` | API key |
| `FAL_IMAGE_MODEL` | Default image model |
| `FAL_VIDEO_MODEL` | Default video model |
| `PREFERRED_IMAGE_VENDOR=fal` | Makes Fal.ai the default image provider |
| `PREFERRED_VIDEO_VENDOR=fal` | Makes Fal.ai the default video provider |

If you do not set a default model, the agent asks you to select one. If you name a model in the chat, the agent uses that model.

> [!CAUTION]
> Do not use the variable `VITE_FAL_KEY`. Do not put the key in browser code. If you do, a person who opens the site can read the key.

## Models

The file [`shared/fal-models.ts`](shared/fal-models.ts) controls the models, limits, and defaults. OpenChatCut accepts only the models in this file.

### Image models

| Model ID | Model | Images for each request | Resolutions | Maximum reference images | Can edit an image | Default |
|---|---|---|---|---|---|---|
| `nano-banana-2` | [Nano Banana 2](https://fal.ai/models/fal-ai/nano-banana-2/api) | 1 to 4 | 0.5K, 1K, 2K, 4K | 14 | Yes | 1K, auto |
| `nano-banana-pro` | [Nano Banana Pro](https://fal.ai/docs/model-api-reference/image-generation-api/nano-banana-pro) | 1 to 4 | 1K, 2K, 4K | 14 | Yes | 1K, auto |
| `gpt-image-2` | [GPT Image 2](https://fal.ai/models/openai/gpt-image-2/api) | 1 to 4 | 1K | 16 | Yes | 1K, 4:3 |
| `flux-2` | [FLUX.2](https://fal.ai/models/fal-ai/flux-2/api) | 1 to 4 | 1K | None | No | 1K, 4:3 |
| `flux-2-pro` | [FLUX.2 Pro](https://fal.ai/models/fal-ai/flux-2-pro/api) | 1 | 1K | 4 | Yes | 1K, 4:3 |
| `seedream-5-pro` | [Seedream 5.0 Pro](https://fal.ai/models/bytedance/seedream/v5/pro/text-to-image/api) | 1 | 1K, 2K | 10 | Yes | 2K, auto |
| `ideogram-4` | [Ideogram 4](https://fal.ai/models/ideogram/v4/api) | 1 to 4 | 1K | None | No | 1K, 1:1 |
| `qwen-image-3` | [Qwen Image 3](https://fal.ai/models/alibaba/qwen-image-3/text-to-image/api) | 1 to 4 | 1K | None | No | 1K, 1:1 |
| `recraft-v3` | [Recraft V3](https://fal.ai/models/fal-ai/recraft/v3/text-to-image/api) | 1 | 1K | 1 | Yes | 1K, 1:1 |

### Video models

| Model ID | Model | Resolutions | Duration (seconds) | Maximum references | Frame inputs | Audio control | Default |
|---|---|---|---|---|---|---|---|
| `seedance-2.5` | [Seedance 2.5](https://fal.ai/models/bytedance/seedance-2.5/text-to-video/api) | 480p, 720p | 4 to 30 | 30 images, 10 videos, 10 audio files | First, last | Yes | 720p, 5 s, auto |
| `seedance-2.0` | [Seedance 2.0](https://fal.ai/models/bytedance/seedance-2.0/text-to-video/api) | 480p, 720p, 1080p, 4k | 4 to 15 | 9 images, 3 videos, 3 audio files | First, last | Yes | 720p, 5 s, auto |
| `kling-v3-standard` | [Kling 3.0 Standard](https://fal.ai/models/fal-ai/kling-video/v3/standard/text-to-video/api) | 720p | 3 to 15 | None | First, last | Yes | 720p, 5 s, 16:9 |
| `kling-v3-pro` | [Kling 3.0 Pro](https://fal.ai/models/fal-ai/kling-video/v3/pro/text-to-video/api) | 1080p | 3 to 15 | None | First, last | Yes | 1080p, 5 s, 16:9 |
| `kling-o3-standard` | [Kling O3 Standard](https://fal.ai/models/fal-ai/kling-video/o3/standard/reference-to-video/api) | 720p | 3 to 15 | 4 images | None | Yes | 720p, 5 s, 16:9 |
| `kling-o3-pro` | [Kling O3 Pro](https://fal.ai/models/fal-ai/kling-video/o3/pro/reference-to-video/api) | 1080p | 3 to 15 | 4 images | None | Yes | 1080p, 5 s, 16:9 |
| `veo-3.1` | [Veo 3.1](https://fal.ai/models/fal-ai/veo3.1/api) | 720p, 1080p, 4k | 4, 6, 8 | None | First | Yes | 720p, 8 s, 16:9 |
| `veo-3.1-fast` | [Veo 3.1 Fast](https://fal.ai/models/fal-ai/veo3.1/fast/image-to-video/api) | 720p, 1080p, 4k | 4, 6, 8 | None | First | Yes | 720p, 8 s, 16:9 |
| `wan-3.0` | [Wan 3.0](https://fal.ai/models/alibaba/wan-3.0/text-to-video/api) | 480p, 720p, 1080p | 5, 10 | None | First, last | Yes | 1080p, 5 s, adaptive |
| `minimax-h3-max` | [MiniMax H3 Max](https://fal.ai/models/minimax/h3-max/text-to-video/api) | 480p, 768p, 1080p | 5 to 15 | 9 images, 3 videos, 3 audio files | None | No | 768p, 5 s, 16:9 |
| `pixverse-v6` | [PixVerse V6](https://fal.ai/models/fal-ai/pixverse/v6/text-to-video/api) | 360p, 540p, 720p, 1080p | 1 to 15 | None | First | Yes | 720p, 5 s, 16:9 |

## Make an image or a video

An agent calls `submit_image` or `submit_video` with `model: "fal"`. The `falModel` value gives the model ID.

The server examines the request before it uploads a file. It rejects a request that the model does not support.

The server uploads reference files to Fal.ai. These size limits apply:

| Reference file | Maximum size |
|---|---|
| Image | 30 MB |
| Video | 50 MB |
| Audio | 15 MB |

A model can have lower limits.

## Continue after an interruption

| Type | Result after an interruption |
|---|---|
| Video | The server saves the request ID. It continues the same request and does not send a new one. |
| Image | The server cannot continue the request. |

Before you make the same image again, examine the request history in your Fal.ai account. This step prevents a second cost.

## Test the provider

Run this command:

```bash
npm run verify:fal
```

The test does not use an API key and has no cost. `npm test` also includes this test.

## Add a model

1. Read the official input and output schemas of the model.
2. Add the model to `shared/fal-models.ts`. Include its ID, endpoints, document link, limits, and defaults.
3. If the request fields are different, add a mapping to `server/plugins/fal-catalog-input.ts`.
4. Add tests for correct requests and incorrect requests.
5. Run `npm run verify:fal`.
6. Run `npm run lint && npx tsc -b`.
7. Run `npm test && npm run build`.
