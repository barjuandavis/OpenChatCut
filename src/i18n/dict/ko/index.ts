// KO dictionary assembly, split by the same fields as dict/en. Untranslated
// entries fall back to English, then to the Chinese original.
import audio from './audio';
import captions from './captions';
import chat from './chat';
import components from './components';
import editor from './editor';
import exportPanel from './exportPanel';
import fx from './fx';
import library from './library';
import media from './media';
import review from './review';
import settings from './settings';
import timeline from './timeline';
import topbar from './topbar';
import transcript from './transcript';

export const KO: Record<string, string> = Object.assign(
  {
    "Magnetise clips": "클립 간격 없애기",
    "Unlock the track first": "먼저 트랙 잠금을 해제하세요",
    "Select clips starting at or before the selected clip ([)": "같은 시점 또는 이전에 시작하는 클립 선택 ([)",
    "Select clips starting at or after the selected clip (])": "같은 시점 또는 이후에 시작하는 클립 선택 (])",
    "Normalize audio": "오디오 정규화",
    "Processing audio…": "오디오 처리 중…",
    "Compress and set peak to −1 dBFS before volume": "음량 조절 전에 압축하고 피크를 −1 dBFS로 설정",
    "Could not normalize audio. Check the clip and try again.": "오디오를 정규화하지 못했습니다. 클립을 확인하고 다시 시도하세요.",
    "VST3 effects": "VST3 효과",
    "Scan installed effects": "설치된 효과 검색",
    "Apply effect": "효과 적용",
    "Remove rendered effect": "렌더링된 효과 제거"
  },
  audio, captions, chat, components, editor, exportPanel, fx,
  library, media, review, settings, timeline, topbar, transcript,
);
