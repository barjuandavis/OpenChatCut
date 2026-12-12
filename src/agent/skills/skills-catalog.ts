import { getPluginSkill } from './plugin-skills';
import type { SkillDefinition } from './skill-types';

interface CreativeSkillMetadata {
  id: string;
  slug: string;
  name: string;
  nameZh: string;
  summary: string;
  scenarios: string[];
}

export const CREATIVE_SKILL_METADATA: CreativeSkillMetadata[] = [
  {
    id: '11111111-1240-4000-8000-000000000015',
    slug: 'livestream-to-clips',
    name: 'Livestream to Clips',
    nameZh: '直播智能切片',
    summary: 'Turn livestream recordings into publishable highlights grounded in the footage, from shopping and gaming to interviews, lessons, entertainment, sports, and music.',
    scenarios: [
      'livestream-to-clips',
      'live-highlights',
      'stream-clips',
      'gaming-highlights',
      'commerce-clips',
      '直播切片'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000004',
    slug: 'long-video-to-shorts',
    name: 'Long Video to Shorts',
    nameZh: '长视频转短视频',
    summary: 'Turn a long podcast, interview, lesson, or livestream into social clips and highlights.',
    scenarios: [
      'long-video-to-shorts',
      'reels',
      'tiktok',
      'shorts',
      'social-clips',
      'highlight-reel'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000012',
    slug: 'multi-clips-to-reels',
    name: 'Multi Clips to Reels',
    nameZh: '多素材剪 Reels',
    summary: 'Cut product, event, travel, or gaming footage into Reels for social media.',
    scenarios: [
      'multi-clips-to-reels',
      'multi-clips-to-shorts',
      'raw-clips',
      'reels',
      'tiktok',
      'shorts'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000005',
    slug: 'ai-cinematic-short-film',
    name: 'AI Cinematic Short Film',
    nameZh: 'AI 电影感短片',
    summary: 'Plan and produce a cinematic AI short, from story and shot prompts to continuity and final review.',
    scenarios: [
      'ai-film',
      'cinematic',
      'seedance',
      'story',
      'short-film',
      'video-generation'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000006',
    slug: 'product-ad-video-script',
    name: 'Product Ad Video Script',
    nameZh: '产品广告脚本',
    summary: 'Turn a product or landing page into ad concepts, hooks, storyboards, captions, calls to action, and visual direction.',
    scenarios: [
      'ad',
      'e-commerce',
      'landing-page',
      'marketing',
      'product',
      'script'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000011',
    slug: 'explainer-video',
    name: 'Explainer Video',
    nameZh: '解说视频制作',
    summary: 'Build a complete explainer from a topic, script, voiceover, product workflow, or data.',
    scenarios: [
      'concept',
      'course',
      'data',
      'education',
      'explainer',
      'explainer-video'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000008',
    slug: 'motion-graphic-placement',
    name: 'Motion Graphic Placement',
    nameZh: '动效点缀指南',
    summary: 'Add motion accents at the right moments without obscuring the content.',
    scenarios: [
      'creator-video',
      'interview',
      'lecture',
      'motion-graphic-placement',
      'motion-graphics',
      'podcast'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000009',
    slug: 'storyboard-shot-breakdown',
    name: 'Storyboard Shot Breakdown',
    nameZh: '拉片分镜图',
    summary: 'Analyze shots and generate storyboard reference images.',
    scenarios: [
      'cinematography',
      'director-logic',
      'film-analysis',
      'shot-analysis',
      'shot-breakdown',
      'storyboard'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000010',
    slug: 'video-thumbnail-generator',
    name: 'Video Thumbnail Generator',
    nameZh: '视频封面生成',
    summary: 'Create platform-ready covers using the video and its actual frames.',
    scenarios: [
      'bilibili-cover',
      'cover-image',
      'poster',
      'shorts-cover',
      'thumbnail',
      'video-cover'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000014',
    slug: 'news-rough-cut',
    name: 'News Rough Cut',
    nameZh: '新闻智能粗剪',
    summary: 'Cut news footage into a coherent, tightly paced short using only the original audio.',
    scenarios: [
      'news-rough-cut',
      'news-cut',
      '新闻剪辑',
      '粗剪新闻',
      'news footage',
      'rough-cut-news'
    ]
  },
  {
    id: '11111111-1240-4000-8000-000000000013',
    slug: 'skill-creator',
    name: 'Skill Creator',
    nameZh: '技能创作器',
    summary: 'Turn a recurring workflow or idea into a reusable SKILL.md and install it locally.',
    scenarios: [
      'create-skill',
      'skill-creator',
      'make-a-skill',
      'new-skill',
      'workflow-capture',
      '创建技能',
      '写技能',
      '把流程做成技能'
    ]
  }
];

export const CREATIVE_SKILLS: SkillDefinition[] = CREATIVE_SKILL_METADATA.flatMap((metadata) => {
  const file = getPluginSkill(metadata.slug);
  if (!file) {
    if (typeof import.meta.env !== 'undefined') {
      throw new Error(`Creative skill metadata references missing SKILL.md: ${metadata.slug}`);
    }
    return [];
  }
  return [{
    ...metadata,
    description: file.description,
    body: file.body,
    files: file.files,
    source: 'builtin',
  }];
});

let customSkills: SkillDefinition[] = [];

export function setCustomSkills(list: SkillDefinition[]): void {
  customSkills = list;
}

/** Built-in then custom skills shown in the Creative Mode picker. */
export function allCreativeSkills(): SkillDefinition[] {
  return [...CREATIVE_SKILLS, ...customSkills];
}

export const findSkill = (id: string | null | undefined): SkillDefinition | undefined =>
  id ? (CREATIVE_SKILLS.find((skill) => skill.id === id) ?? customSkills.find((skill) => skill.id === id)) : undefined;
