// EN dictionary assembly (single source of truth): files are divided into fields, key=Chinese original text, value=English.
// Each field file is filled exclusively by the corresponding scanning and swapping work line and does not touch each other to avoid merge conflicts.
import audio from './audio';
import captions from './captions';
import chat from './chat';
import components from './components';
import editor from './editor';
import exportPanel from './exportPanel';
import fx from './fx';
import generate from './generate';
import library from './library';
import media from './media';
import progress from './progress';
import review from './review';
import script from './script';
import settings from './settings';
import timeline from './timeline';
import topbar from './topbar';
import transcript from './transcript';

export const EN: Record<string, string> = Object.assign(
  {
    "磁吸片段": "Magnetise clips",
    "请先解锁轨道": "Unlock the track first",
    "选择同时或更早开始的片段 ([)": "Select clips starting at or before the selected clip ([)",
    "选择同时或更晚开始的片段 (])": "Select clips starting at or after the selected clip (])",
    "音频标准化": "Normalize audio",
    "正在处理音频…": "Processing audio…",
    "压缩后将峰值设为 −1 dBFS，再调节音量": "Compress and set peak to −1 dBFS before volume",
    "无法标准化音频，请检查片段后重试。": "Could not normalize audio. Check the clip and try again.",
    "VST3 效果": "VST3 effects",
    "扫描已安装的效果": "Scan installed effects",
    "应用效果": "Apply effect",
    "移除已渲染的效果": "Remove rendered effect"
  },
  audio, captions, chat, components, editor, exportPanel, fx, generate,
  library, media, progress, review, script, settings, timeline, topbar, transcript,
);
