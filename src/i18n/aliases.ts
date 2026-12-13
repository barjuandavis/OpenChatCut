// English-first keys. t() is called with the English source string; the Chinese
// originals in dict/en are kept only as a legacy alias table (Chinese → key), so
// data constants that still hold Chinese labels keep resolving until they are
// flipped too (scripts/i18n-flip.mts rewrites call sites and dictionary keys).
//
// One English string sometimes stands for several Chinese originals that other
// languages translate differently ("Speed": 速度 / 变速). The later ones get a
// '@@context' suffix so every locale keeps its own wording; t() strips the
// suffix when it falls back to the key itself.

/** Chinese original → context suffix, for originals whose English text is shared. */
export const KEY_CONTEXT: Readonly<Record<string, string>> = {
  '变速': 'retime',
  '色': 'color',
  '字幕显示': 'visibility',
  '无': 'option',
  '我的风格': 'design',
  '已指定': 'assigned',
  '请先新建字幕轨道': 'new',
  '进行中': 'activity',
  '即将生成': 'upcoming',
  '工具定义': 'definitions',
  '等待中': 'waiting',
  '风格名称': 'design',
  '正在导入媒体…': 'preview',
  '正在导入素材…': 'pool',
  '复制到剪贴板': 'clipboard',
  '清除': 'remove',
  '图片生成': 'picture',
  '文字稿': 'script',
  '人声': 'vocals',
  '生音乐': 'generate',
  '音乐': 'audio',
  '透明': 'short',
  '轻': 'gentle',
  '读取中…': 'reading',
  '高质量': 'bitrate',
  '还原': 'restore',
  '字重': 'font',
  '倍率': 'ratio',
  '饱和度': 'degree',
  '生图': 'generate',
  '强': 'short',
  '褪色': 'faded',
  '生视频': 'generate',
  'MG 动画': 'spaced',
  '选择中…': 'short',
  '下载中…': 'short',
  '保存中…': 'short',
  '反转': 'reverse',
  '已应用人声隔离': 'chip',
  '加到时间线': 'short',
  '加到时间线：{name}': 'short',
  '选文件': 'short',
  '已禁用': 'off',
  '转写中…': 'short',
  '可灵': 'short',
  '开启': 'state',
  '未开启': 'state',
  '账户': 'profile',
  '注销': 'revoke',
  '强调': 'emphasis',
  ' · {n} 词': 'spaced',
};

/** Legacy Chinese original → English-first key, from the Chinese → English table. */
export function keyAliases(en: Readonly<Record<string, string>>): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const [zh, english] of Object.entries(en)) {
    const context = KEY_CONTEXT[zh];
    const key = context ? `${english}@@${context}` : english;
    if (key !== zh) aliases[zh] = key;
  }
  return aliases;
}

/** English-first key → Chinese original: the Chinese UI dictionary. */
export function chineseUi(aliases: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(aliases).map(([zh, key]) => [key, zh]));
}

/** The text a key shows when no dictionary translates it: itself, minus the context suffix. */
export function keyText(key: string): string {
  return key.replace(/@@\w+$/, '');
}
