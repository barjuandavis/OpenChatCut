// IT dictionary assembly. Italian can fall back to English for entries that
// have not been translated yet, so contributors can land focused updates.
import components from './components';
import captions from './captions';
import localModels from './localModels';
import mcpGuide from './mcpGuide';
import media from './media';
import settings from './settings';
import topbar from './topbar';
import transcript from './transcript';

export const IT: Record<string, string> = Object.assign(
  {
    "Magnetise clips": "Allinea clip senza spazi",
    "Unlock the track first": "Prima sblocca la traccia",
    "Select clips starting at or before the selected clip ([)": "Seleziona clip con inizio simultaneo o precedente ([)",
    "Select clips starting at or after the selected clip (])": "Seleziona clip con inizio simultaneo o successivo (])",
    "Normalize audio": "Normalizza audio",
    "Processing audio…": "Elaborazione audio…",
    "Compress and set peak to −1 dBFS before volume": "Comprimi e imposta il picco a −1 dBFS prima del volume",
    "Could not normalize audio. Check the clip and try again.": "Impossibile normalizzare l’audio. Controlla la clip e riprova.",
    "VST3 effects": "Effetti VST3",
    "Scan installed effects": "Cerca effetti installati",
    "Apply effect": "Applica effetto",
    "Remove rendered effect": "Rimuovi effetto elaborato"
  },
  captions, components, localModels, media, settings, mcpGuide, topbar, transcript,
);
