// Sound-effect vendor group, split out of settingsSchema.ts to stay under the
// 500-line source ceiling. Display-only data: no logic lives here.
import { modelPicker, secret, text, type SettingsGroup } from './settingsFields';

export const SOUND_SETTINGS_GROUP: SettingsGroup = {
  key: 'sound',
  title: "Sound / SFX",
  hint: "submit_sound · Generate effects from text or from the finished cut; any one vendor works.",
  vendors: [
    { key: 'sound/elevenlabs', vendor: 'elevenlabs', title: 'ElevenLabs',
      note: "Shares ELEVENLABS_API_KEY with Voice / TTS; eleven_text_to_sound_v2 supports looping and 0.5–30 s durations.",
      fields: [
        secret('ELEVENLABS_API_KEY', 'API Key'),
        text('ELEVENLABS_BASE_URL', 'Base URL', "Default https://api.elevenlabs.io"),
        modelPicker('ELEVENLABS_SOUND_MODEL', "Sound model", 'eleven_text_to_sound_v2',
          ['eleven_text_to_sound_v2']),
      ] },
    { key: 'sound/sonilo', vendor: 'sonilo', title: 'Sonilo',
      note: "Effects from the finished cut: the rendered video goes to Sonilo, royalty-free and commercially usable (see terms); the same key also scores the cut.",
      fields: [
        secret('SONILO_API_KEY', 'API Key'),
        text('SONILO_BASE_URL', 'Base URL', "Default https://api.sonilo.com"),
      ] },
  ],
};
