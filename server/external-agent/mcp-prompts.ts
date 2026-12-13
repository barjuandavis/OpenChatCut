import { localized } from '../ui-locale.ts';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  type Prompt,
} from '@modelcontextprotocol/sdk/types.js';

const prompts = (): Prompt[] => [
  {
    name: 'create-short-video',
    description: localized({ en: 'Edit the current project into a fast-paced vertical short with a hook, build-up, climax, and ending.', zh: '把当前工程剪成节奏紧凑的竖屏短视频（钩子、推进、高潮、收尾）。' }),
    arguments: [{ name: 'topic', description: localized({ en: 'Topic or focus (optional)', zh: '主题/重点（可选）' }), required: false }],
  },
  {
    name: 'transcribe-and-caption',
    description: localized({ en: 'Transcribe audio and video clips on the timeline and add captions. Skip clips without audio.', zh: '转写时间线上的音频/视频片段并生成字幕（无音轨片段自动跳过）。' }),
    arguments: [{ name: 'track', description: localized({ en: 'Track alias (defaults to the audio track)', zh: '轨道别名，默认音频轨' }), required: false }],
  },
  {
    name: 'add-background-music',
    description: localized({ en: 'Choose and place background music for the timeline and normalize its loudness.', zh: '为当前时间线匹配并放置合适的背景音乐，做响度标准化。' }),
    arguments: [{ name: 'mood', description: localized({ en: 'Mood (optional)', zh: '情绪方向（可选）' }), required: false }],
  },
  {
    name: 'generate-script',
    description: localized({ en: 'Write a voiceover script and plan shots using the current media.', zh: '按当前素材写解说词/口播稿，并规划分镜。' }),
    arguments: [{ name: 'topic', description: localized({ en: 'Topic', zh: '主题' }), required: true }],
  },
  {
    name: 'export-project',
    description: localized({ en: 'Export the current project as an MP4 and report the export history.', zh: '导出当前工程为成片（MP4），并报告导出历史。' }),
    arguments: [{ name: 'format', description: localized({ en: 'mp4 / prores (default mp4)', zh: 'mp4 / prores（默认 mp4）' }), required: false }],
  },
  {
    name: 'clean-up-draft',
    description: localized({ en: 'Review the timeline, remove filler words and silent pauses, and close gaps.', zh: '检查时间线：删除填充词、静音停顿，收紧空隙。' }),
    arguments: [],
  },
];

const promptText = (): Record<string, string> => ({
  'create-short-video': localized({ en: 'Edit the current timeline into a fast-paced vertical short. Review the media and plan the hook, build-up, climax, and ending. Then edit, add music and captions, and run pre-publication checks. Topic: {topic}.', zh: '请把当前时间线剪成节奏紧凑的竖屏短视频：先梳理素材，确定钩子、推进、高潮和收尾，再执行剪辑、配乐、字幕与发布前检查。主题：{topic}。' }),
  'transcribe-and-caption': localized({ en: 'Transcribe the audio and video clips on track {track} and add captions. Skip clips without audio and report which clips you skipped.', zh: '请转写 {track} 轨道的音频/视频片段并生成字幕；没有音轨的片段跳过即可，完成后汇报哪些片段跳过了。' }),
  'add-background-music': localized({ en: 'Choose and place background music for the current timeline. Normalize it to about -14 LUFS and keep the narration clear. {topic}', zh: '请为当前时间线选择并放置合适的背景音乐，标准化到约 -14 LUFS，并确保不与口播冲突。{topic}' }),
  'export-project': localized({ en: 'Export the current project (MP4 by default). Check that all media is available first, then report the export history and file location.', zh: '请导出当前工程为成片（默认 MP4），导出前检查素材完整性，完成后报告导出历史与文件位置。' }),
  'clean-up-draft': localized({ en: 'Review the current timeline. Remove filler words from narration, cut silent pauses, and close gaps while keeping captions in sync with the video.', zh: '请检查当前时间线：删除口播中的填充词、删除静音停顿并收紧空隙，保持字幕与画面同步。' }),
});

export function registerMcpPrompts(server: Server): void {
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: prompts() }));
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
    const track = typeof args.track === 'string' ? args.track.trim() : '';
    const mood = typeof args.mood === 'string' ? args.mood.trim() : '';
    const template = name === 'generate-script'
      ? localized({ en: `Write a voiceover script about “${topic}”. Outline the opening hook, main points, and closing call to action, then plan shots that match the media.`, zh: `请围绕「${topic}」写一段解说词/口播稿：先明确结构（开头钩子、主体要点、结尾行动引导），再规划与素材匹配的分镜。` })
      : promptText()[name];
    if (!template) throw new Error(`Unknown prompt ${name}`);
    const text = template
      .replace(/\{topic\}/g, topic || localized({ en: 'current media', zh: '当前素材' }))
      .replace(/\{track\}/g, track || 'A1');
    return {
      description: prompts().find((prompt) => prompt.name === name)?.description,
      messages: [{
        role: 'user',
        content: { type: 'text', text: mood ? localized({ en: `${text} (mood: ${mood})`, zh: `${text}（氛围：${mood}）` }) : text },
      }],
    };
  });
}
