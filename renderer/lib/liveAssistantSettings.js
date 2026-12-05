import preferences from '../../electron/live-assistant/preferences.json';

export const LIVE_ASSISTANT_DEFAULTS = Object.freeze(preferences.defaults);
export const LIVE_ASSISTANT_VOICES = preferences.voices;

export function liveAssistantFormFromConfig(config) {
  return { ...LIVE_ASSISTANT_DEFAULTS, ...config.liveAssistant };
}

export function liveAssistantSettingsError(value) {
  if (!value || typeof value.enabled !== 'boolean' || !preferences.languages.includes(value.language) ||
      !LIVE_ASSISTANT_VOICES.includes(value.voice) || Object.keys(value).some(key => !Object.hasOwn(LIVE_ASSISTANT_DEFAULTS, key))) {
    return 'Choose a supported Live Assistant language and voice.';
  }
  return null;
}
