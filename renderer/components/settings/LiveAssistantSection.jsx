import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AudioLines, Radio, Volume2 } from 'lucide-react';
import { Switch } from '../ui/index.jsx';
import { RowList, SettingRow, SettingsGroup } from './SettingsParts.jsx';
import { LIVE_ASSISTANT_VOICES } from '../../lib/liveAssistantSettings.js';
import { createProofPlayback, isCableInput, isExplicitDevice, knownProofWav } from '../../lib/liveAssistantProofAudio.js';
import LiveAssistantSession from './LiveAssistantSession.jsx';

const NETWORK_ERRORS = {
  GROQ_KEY_REQUIRED: 'Add and save a Groq API key in Notes.',
  CAPACITY_UNVERIFIED: 'Requires verified Groq account capacity.',
  BUDGET_EXHAUSTED: 'The test budget is exhausted.',
  RATE_LIMITED: 'Groq asked MeetScribe to wait. Try again after the cooldown.',
  GROQ_ACCESS_DENIED: 'Groq denied access. Check your saved key and Orpheus access.',
  BUSY: 'Finish the current Live Assistant task first.',
  TIMEOUT: 'Groq did not respond in time.',
};

export default function LiveAssistantSection({ preferences, onChange, active, resetToken, savedForm, saveRevision, savedEnabled, onOpenNotes }) {
  const api = window.meetscribe?.liveAssistant;
  const [status, setStatus] = useState(null);
  const [network, setNetwork] = useState('Not run');
  const [playback, setPlayback] = useState('Not run');
  const [remote, setRemote] = useState('Not confirmed');
  const [devices, setDevices] = useState(null);
  const [deviceId, setDeviceId] = useState('');
  const [consent, setConsent] = useState(false);
  const [played, setPlayed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [sessionActive, setSessionActive] = useState(false);
  const epoch = useRef(0);
  const networkJob = useRef(null);
  const playbackJob = useRef(null);
  const enabled = preferences.enabled && savedEnabled;

  useEffect(() => {
    if (!active) return;
    let current = true;
    let retry;
    async function readStatus(retried = false) {
      try {
        const reply = await api?.status();
        if (!current) return;
        // A restored tab may mount just before Electron finishes attaching the document.
        if (reply?.code === 'FORBIDDEN' && !retried) {
          retry = setTimeout(() => void readStatus(true), 100);
          return;
        }
        setStatus(reply?.ok ? reply.value : { available: false });
      } catch { if (current) setStatus({ available: false }); }
    }
    void readStatus();
    return () => { current = false; clearTimeout(retry); };
  }, [active, api, savedEnabled, saveRevision]);

  const cancelJobs = useCallback(() => {
    epoch.current++;
    if (networkJob.current) void api?.cancelTest(networkJob.current).catch(() => {});
    networkJob.current = null;
    playbackJob.current?.dispose();
    playbackJob.current = null;
  }, [api]);

  useEffect(() => {
    setNetwork('Not run');
    setPlayback('Not run');
    setRemote('Not confirmed');
    setPlayed(false);
    setPlaying(false);
    setDevices(null);
    setDeviceId('');
    setConsent(false);
    return cancelJobs;
  }, [active, cancelJobs, enabled, resetToken]);

  const ready = enabled && status?.enabled === true;
  const canTest = active && ready && status.available && !sessionActive;
  function change(field, value) { onChange('liveAssistant', { ...preferences, [field]: value }); }
  function clearPlayback() {
    playbackJob.current?.dispose();
    playbackJob.current = null;
    setPlayed(false);
    setPlaying(false);
    setPlayback('Not run');
    setRemote('Not confirmed');
  }

  function beforeSessionStart() {
    cancelJobs();
    clearPlayback();
    setNetwork('Not run');
  }

  async function testNetwork() {
    if (!canTest || !status.groqKeyConfigured || status.networkTestBlock || networkJob.current) return;
    const testId = crypto.randomUUID();
    networkJob.current = testId;
    setNetwork('Contacting Groq…');
    try {
      const result = await api.testOrpheus(testId, preferences.voice);
      if (networkJob.current !== testId) return;
      setNetwork(result?.ok && result.value?.network === 'passed'
        ? 'Passed. Groq returned a valid Orpheus WAV.'
        : (NETWORK_ERRORS[result?.code] || 'Orpheus network test failed.'));
    } catch {
      if (networkJob.current === testId) setNetwork('Orpheus network test failed.');
    } finally {
      if (networkJob.current === testId) networkJob.current = null;
    }
  }

  async function findDevices() {
    if (!canTest) return;
    clearPlayback();
    setDeviceId('');
    const generation = ++epoch.current;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      if (generation === epoch.current) setDevices(list.filter(device => isExplicitDevice(device) && isCableInput(device)));
    } catch {
      if (generation === epoch.current) {
        setDevices([]);
        setPlayback('Could not read audio outputs.');
      }
    }
  }

  async function testPlayback() {
    if (!canTest || !deviceId || !consent || playing) return;
    clearPlayback();
    setPlaying(true);
    setPlayback('Verifying the selected output…');
    const player = createProofPlayback({ onLost: () => {
      if (playbackJob.current !== player) return;
      clearPlayback();
      setDevices(null);
      setDeviceId('');
      setPlayback('Audio devices changed. Find and select CABLE Input again.');
    } });
    playbackJob.current = player;
    try {
      await player.select(deviceId);
      if (playbackJob.current !== player) return;
      setPlayback('Playing three test tones on CABLE Input…');
      await player.play(knownProofWav());
      if (playbackJob.current !== player) return;
      setPlayback('Passed. Three tones finished on the selected CABLE Input.');
      setPlayed(true);
    } catch {
      if (playbackJob.current === player) setPlayback('Playback failed. Check permission and the selected CABLE Input.');
    } finally {
      if (playbackJob.current === player) {
        setPlaying(false);
        if (!player.snapshot()) {
          player.dispose();
          playbackJob.current = null;
        }
      }
    }
  }

  if (!status) return <SettingsGroup title="Live Assistant"><p className="text-caption text-graphite" role="status">Checking availability…</p></SettingsGroup>;
  if (!status.available) return (
    <SettingsGroup title="Live Assistant" icon={<Radio size={18} aria-hidden="true" />}>
      <p className="text-body-sm text-graphite">Setup is currently available on Windows x64. Live Assistant is unavailable here.</p>
    </SettingsGroup>
  );

  return (
    <div className="space-y-16">
      <SettingsGroup title="Live Assistant" icon={<Radio size={18} aria-hidden="true" />}
        description="Choose whether to make Live Assistant available in MeetScribe.">
        <RowList>
          <SettingRow label="Enable Live Assistant" htmlFor="live-assistant-enabled"
            description="Save your preference here. Listening and speech require a separate start.">
            <Switch id="live-assistant-enabled" checked={preferences.enabled} disabled={!savedForm} onChange={value => change('enabled', value)} />
          </SettingRow>
          <SettingRow label="Speech language" description="Orpheus speech output">
            <span className="text-caption text-ink">English</span>
          </SettingRow>
          <SettingRow label="English voice" htmlFor="live-assistant-voice">
            <select id="live-assistant-voice" className="input w-128" value={preferences.voice} disabled={!savedForm}
              onChange={event => change('voice', event.target.value)}>
              {LIVE_ASSISTANT_VOICES.map(voice => <option key={voice} value={voice}>{voice[0].toUpperCase() + voice.slice(1)}</option>)}
            </select>
          </SettingRow>
        </RowList>
      </SettingsGroup>

      {active && api?.documents && api.onEvent && <LiveAssistantSession key={resetToken} api={api} status={status} ready={ready}
        beforeStart={beforeSessionStart} onActivity={setSessionActive} onStatus={setStatus} />}

      <SettingsGroup title="Groq connection" icon={<AudioLines size={18} aria-hidden="true" />}
        description="Live Assistant uses your existing Groq API key.">
        <RowList>
          <SettingRow label="Saved API key" description={status.groqKeyConfigured ? 'Configured' : 'Missing. Select Groq in Notes to add and save a key.'}>
            <button className="btn-ghost btn-sm" type="button" onClick={onOpenNotes}>Open Notes settings</button>
          </SettingRow>
          <SettingRow label="Orpheus network test" description="Sends one fixed test sentence to Groq using the selected voice.">
            <button className="btn-ghost btn-sm" type="button" onClick={testNetwork}
              disabled={!canTest || Boolean(status.networkTestBlock) || network === 'Contacting Groq…'}>Test Orpheus</button>
          </SettingRow>
        </RowList>
        {canTest && NETWORK_ERRORS[status.networkTestBlock] && <p className="text-caption text-graphite">{NETWORK_ERRORS[status.networkTestBlock]}</p>}
        <p className="text-caption text-graphite" role="status">Network test · {network}</p>
      </SettingsGroup>

      <SettingsGroup title="Google Meet audio route" icon={<Volume2 size={18} aria-hidden="true" />}
        description={status.routedAvailable ? 'A verified route is available.' : 'Live speech is gated until the Windows call audio proof is complete.'}>
        <RowList>
          <SettingRow label="Virtual cable" description="Install VB-CABLE if needed. In Google Meet, select CABLE Output as the microphone and physical headphones as the speakers. Restore your physical mic after testing.">
            <button className="btn-ghost btn-sm" type="button" onClick={findDevices} disabled={!canTest}>Find CABLE Input</button>
          </SettingRow>
          <SettingRow label="Test output" htmlFor="live-assistant-sink" description={devices?.length === 0 ? 'No CABLE Input was found.' : 'Choose the VB-CABLE playback endpoint explicitly.'}>
            <select id="live-assistant-sink" className="input w-[224px]" value={deviceId} disabled={!canTest || !devices?.length}
              onChange={event => { clearPlayback(); setDeviceId(event.target.value); }}>
              <option value="">Select output</option>
              {devices?.map(device => <option key={device.deviceId} value={device.deviceId}>{device.label}</option>)}
            </select>
          </SettingRow>
          <SettingRow label="Participants agreed to this test" htmlFor="live-assistant-consent">
            <Switch id="live-assistant-consent" checked={consent} disabled={!canTest || !deviceId} onChange={value => { clearPlayback(); setConsent(value); }} />
          </SettingRow>
          <SettingRow label="Selected output test" description="Plays three known tones through CABLE Input.">
            <button className="btn-ghost btn-sm" type="button" onClick={testPlayback}
              disabled={!canTest || !deviceId || !consent || playing}>Play test tones</button>
          </SettingRow>
        </RowList>
        {!canTest && <p className="text-caption text-graphite">{sessionActive ? 'Stop the session before testing the route.' : 'Enable Live Assistant and save before running tests.'}</p>}
        <p role="status" className="text-caption text-graphite">Playback test · {playback}</p>
        <div className="flex flex-wrap items-center gap-8">
          <p role="status" className="text-caption text-graphite">Remote confirmation · {remote}</p>
          {canTest && played && <>
            <button className="btn-ghost btn-sm" type="button" onClick={() => setRemote('Participant reported hearing the tones.')}>Participant heard tones</button>
            <button className="btn-ghost btn-sm" type="button" onClick={() => setRemote('Participant reported no audio.')}>Participant heard nothing</button>
          </>}
        </div>
      </SettingsGroup>
    </div>
  );
}
