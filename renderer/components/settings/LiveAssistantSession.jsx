import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FileText, Radio } from 'lucide-react';
import { createLiveAssistantInput } from '../../lib/liveAssistantInput.js';
import { RowList, SettingRow, SettingsGroup } from './SettingsParts.jsx';

const MESSAGES = {
  CONTROLS_HIDDEN: 'Session stopped because the controls were hidden.',
  ROUTE_UNVERIFIED: 'Listening requires a verified Windows call audio route.',
  ROUTE_LOST: 'Session stopped because the audio route changed.',
  PERMISSION_LOST: 'Session stopped because system audio permission was denied or lost.',
  DEVICE_LOST: 'Session stopped because an audio device changed.',
  INPUT_ENDED: 'The system audio stream ended.',
  CALL_ENDED: 'The meeting ended.',
  SESSION_EXPIRED: 'The session expired. Start again when you’re ready.',
  GROQ_KEY_REQUIRED: 'Add and save a Groq API key in Notes.',
  GROQ_ACCESS_DENIED: 'Groq denied access to the requested model.',
  MODEL_UNAVAILABLE: 'The requested Groq model is unavailable.',
  MODEL_UNVERIFIED: 'GPT-OSS 20B access needs verification for this Groq account.',
  CAPACITY_UNVERIFIED: 'Groq account capacity needs verification.',
  BUDGET_EXHAUSTED: 'The Live Assistant budget is exhausted.',
  RATE_LIMITED: 'Groq asked MeetScribe to wait. Resume after the cooldown.',
  BUSY: 'Finish the current Live Assistant task first.',
  INVALID_REQUEST: 'Check that the question fits within 2,000 UTF-8 bytes.',
  INVALID_DRAFT: 'Groq returned a draft that could not be verified.',
  DOCUMENT_CHANGED: 'A source changed. Select it again before asking.',
  SOURCES_CHANGED: 'Selected documents changed.',
  TURN_TIMEOUT: 'The turn exceeded its time limit.',
  TIMEOUT: 'Groq did not respond in time.',
  NO_SPEECH: 'The clip contained no recognized speech.',
  SPEECH_UNAVAILABLE: 'Speak requires a current draft, unmuted speech and a verified route.',
  STALE_TURN: 'Ask again to get a current draft.',
  PICK_FAILED: 'The file picker could not open.',
  PDF_NO_TEXT: 'The PDF has no readable text layer.',
  PDF_MALFORMED: 'The PDF is malformed.',
  PDF_ENCRYPTED: 'The PDF requires a password.',
  PDF_PAGE_LIMIT: 'The PDF exceeds 60 pages.',
  FILE_TOO_LARGE: 'The file exceeds 5 MiB.',
  FILE_COUNT_LIMIT: 'The corpus allows 12 documents.',
  TOTAL_BYTES_LIMIT: 'The corpus allows 20 MiB of files.',
  FILE_UNREADABLE: 'The file could not be read.',
  FILE_UNSUPPORTED: 'Choose TXT, Markdown or PDF.',
  EMPTY_DOCUMENT: 'The document is empty.',
  INVALID_TEXT_ENCODING: 'Save the document as UTF-8 or UTF-16 with a byte-order mark.',
  INDEX_LIMIT: 'The file would exceed the document index limit.',
  EXTRACTION_TIMEOUT: 'Document extraction took too long.',
};
const messageFor = code => MESSAGES[code] || 'Live Assistant could not complete the action.';
const refOf = ({ documentId, versionId }) => ({ documentId, versionId });
const matches = (left, right) => left.documentId === right.documentId && left.versionId === right.versionId;

function Draft({ draft, canSpeak, onSpeak }) {
  return (
    <section aria-labelledby="live-assistant-draft-heading" className="space-y-12">
      <div className="flex flex-wrap items-center justify-between gap-8">
        <h3 id="live-assistant-draft-heading" className="text-body-sm font-medium text-ink">Draft</h3>
        <button type="button" className="btn-ink btn-sm" disabled={!canSpeak} onClick={onSpeak}>Speak</button>
      </div>
      {draft && <div lang={draft.language === 'hinglish' ? 'hi-Latn' : draft.language} className="space-y-12">
        {draft.message && <p className="text-body-sm text-ink" role="status">{draft.message}</p>}
        {draft.claims.length > 0 && <ol aria-label="Cited claims" className="space-y-12">
          {draft.claims.map(({ text, citation }, index) => (
            <li key={`${citation.passageId}-${index}`} className="space-y-4">
              <p className="text-body-sm text-ink break-words">{text}</p>
              <details className="text-caption text-graphite">
                <summary className="cursor-pointer underline underline-offset-4 break-all focus-visible:outline">
                  {citation.title}{citation.page ? ` · Page ${citation.page}` : citation.section ? ` · ${citation.section}` : ''}
                </summary>
                <blockquote className="mt-8 border-l border-graphite/40 pl-12 whitespace-pre-wrap break-words">{citation.quote}</blockquote>
              </details>
            </li>
          ))}
        </ol>}
      </div>}
    </section>
  );
}

export default function LiveAssistantSession({ api, status, ready, beforeStart, onActivity, onStatus }) {
  const [view, setView] = useState(null);
  const [pending, setPending] = useState(false);
  const [activeTurn, setActiveTurn] = useState(null);
  const [draft, setDraft] = useState(null);
  const [message, setMessage] = useState('');
  const [question, setQuestion] = useState('');
  const [language, setLanguage] = useState('auto');
  const [consent, setConsent] = useState(false);
  const [documents, setDocuments] = useState([]);
  const [documentBusy, setDocumentBusy] = useState(false);
  const [documentMessage, setDocumentMessage] = useState('');
  const current = useRef(null);
  const documentsJob = useRef(null);

  const stop = useCallback((reason, display = true) => {
    const job = current.current;
    current.current = null;
    if (job?.capture) job.capture.dispose();
    else if (job?.id) void api.stop(job.id).catch(() => {});
    onActivity(false);
    if (!display) return;
    setView(null);
    setPending(false);
    setActiveTurn(null);
    setDraft(null);
    setQuestion('');
    setConsent(false);
    setMessage(reason);
  }, [api, onActivity]);

  const update = useCallback((job, fields) => {
    job.view = { ...job.view, ...fields };
    setView(job.view);
  }, []);

  useEffect(() => {
    let active = true;
    if (!ready) stop('');
    setDocumentBusy(false);
    if (ready) void api.documents.list().then(reply => {
      if (!active || documentsJob.current) return;
      if (reply?.ok) setDocuments(reply.value);
      else setDocumentMessage(messageFor(reply?.code));
    }).catch(() => { if (active) setDocumentMessage(messageFor()); });

    const unlisten = api.onEvent(event => {
      const job = current.current;
      if (!job) return;
      if (event.type === 'started' && !job.id && job.mode === event.mode) job.id = event.sessionId;
      if (event.sessionId !== job.id) return;
      if (event.type === 'stopped') {
        job.id = null;
        stop(event.reason === 'USER_STOP' ? 'Session stopped.' : messageFor(event.reason));
        void api.status().then(reply => { if (active && reply?.ok) onStatus(reply.value); }).catch(() => {});
      } else if (event.type === 'paused') {
        job.turnId = null;
        update(job, { state: 'paused', speakableTurnId: null });
        setActiveTurn(null);
        setDraft(null);
        setMessage(event.reason === 'USER_PAUSE' ? 'Session paused.' : messageFor(event.reason));
      } else if (event.type === 'resumed') {
        update(job, { state: 'active' });
        setMessage('Session resumed.');
      } else if (event.type === 'mute-changed') {
        update(job, { muted: event.muted, speakableTurnId: event.speakableTurnId });
        if (job.turnKind === 'speech' && event.muted) setActiveTurn(null);
        setMessage(event.muted ? 'Speech muted.' : 'Speech unmuted.');
      } else if (event.type === 'sources-changed') {
        job.turnId = null;
        setActiveTurn(null);
        update(job, { sourceRevision: event.sourceRevision, sources: event.sources, speakableTurnId: null });
        setDraft(null);
        setMessage(messageFor('SOURCES_CHANGED'));
      } else if (event.type === 'turn-started') {
        job.turnId = event.turnId;
        job.turnKind = event.kind;
        job.citedDraft = false;
        setActiveTurn(event.turnId);
        update(job, { speakableTurnId: null });
        if (event.kind === 'answer') setDraft(null);
        setMessage(event.kind === 'speech' ? 'Sending the verified draft to Orpheus…' : 'Preparing a draft…');
      } else if (event.type === 'draft' && event.turnId === job.turnId && event.sourceRevision === job.view.sourceRevision) {
        setDraft(event);
        job.citedDraft = Boolean(event.claims.length);
      } else if (event.type === 'turn-ended' && event.turnId === job.turnId) {
        setActiveTurn(null);
        update(job, { speakableTurnId: event.speakable ? event.turnId : null });
        const completed = job.turnKind === 'speech' ? 'Playback finished.' : job.citedDraft ? 'Draft ready.' : 'Turn finished.';
        setMessage(event.reason === 'COMPLETED' ? completed :
          event.reason === 'NO_EVIDENCE' ? '' : messageFor(event.reason));
      }
    });
    const visibility = () => { if (document.hidden && current.current) stop(messageFor('CONTROLS_HIDDEN')); };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      active = false;
      documentsJob.current = null;
      document.removeEventListener('visibilitychange', visibility);
      unlisten();
      stop('', false);
    };
  }, [api, onStatus, ready, stop, update]);

  async function start(mode) {
    if (!ready || document.hidden || current.current) return;
    beforeStart();
    const job = { id: null, mode, capture: null, view: { mode, state: 'active', muted: true, sources: [], sourceRevision: 0 } };
    current.current = job;
    setMessage(mode === 'routed' ? 'Opening system audio…' : 'Starting a text-only session…');
    setPending(true);
    onActivity(true);
    try {
      let reply;
      if (mode === 'routed') {
        job.capture = createLiveAssistantInput({ bridge: api, onEvent: event => {
          if (current.current === job && event.type === 'capture-error') setMessage(messageFor(event.code));
        } });
        job.id = await job.capture.start({ acknowledgeAllSystem: consent, language });
        const response = await api.status();
        reply = response?.ok && response.value.session?.sessionId === job.id ? { ok: true, value: response.value.session } : { ok: false, code: response?.code };
      } else {
        reply = await api.start('text-only', language);
      }
      if (current.current !== job) {
        if (!job.capture && reply?.ok) void api.stop(reply.value.sessionId).catch(() => {});
        return;
      }
      if (!reply?.ok) throw Object.assign(new Error('Could not start the session'), { code: reply?.code });
      job.id = reply.value.sessionId;
      update(job, reply.value);
      setMessage('Session started.');
    } catch (error) {
      if (current.current === job) stop(messageFor(error.code));
    } finally {
      if (current.current === job) setPending(false);
    }
  }

  async function command(action) {
    const job = current.current;
    if (!job?.id) return;
    try {
      const reply = await action(job);
      if (current.current === job && reply?.ok === false) setMessage(messageFor(reply.code));
      return reply?.ok !== false;
    } catch (error) {
      if (current.current === job) setMessage(messageFor(error.code));
      return false;
    }
  }

  async function editDocuments(action, refreshList = true) {
    if (!ready || documentsJob.current) return;
    const marker = {};
    documentsJob.current = marker;
    setDocumentBusy(true);
    try {
      const reply = await action();
      if (documentsJob.current !== marker) return;
      if (!reply?.ok) { setDocumentMessage(messageFor(reply?.code)); return; }
      if (!refreshList) return;
      const list = await api.documents.list();
      if (documentsJob.current !== marker) return;
      if (list?.ok) setDocuments(list.value);
      const rejected = reply.value?.rejected;
      const imported = reply.value?.imported?.length;
      setDocumentMessage(rejected?.length ? rejected.map(item => `${item.title}. ${messageFor(item.code)}`).join(' ') :
        (imported ? `Imported ${imported} ${imported === 1 ? 'document' : 'documents'}.` : ''));
    } catch { if (documentsJob.current === marker) setDocumentMessage(messageFor()); }
    finally {
      if (documentsJob.current === marker) { documentsJob.current = null; setDocumentBusy(false); }
    }
  }
  const toggleSource = doc => editDocuments(async () => {
    const job = current.current;
    if (!job?.id) return { ok: false, code: 'STALE_SESSION' };
    const previous = job.view.sources;
    const sources = previous.some(ref => matches(ref, doc)) ? previous.filter(ref => !matches(ref, doc)) : [...previous, refOf(doc)];
    const reply = await api.documents.select(job.id, sources);
    if (current.current === job && reply?.ok && reply.value.sourceRevision > job.view.sourceRevision) {
      update(job, { ...reply.value, speakableTurnId: null });
      setDraft(null);
    }
    return reply;
  }, false);
  async function ask(event) {
    event.preventDefault();
    if (!question.trim() || !view || pending || activeTurn || view.state !== 'active' || documentBusy) return;
    const asked = await command(job => api.submitText(job.id, question));
    if (asked && current.current) setQuestion('');
  }

  const routed = view?.mode === 'routed';
  const paused = view?.state === 'paused';
  const canSpeak = Boolean(ready && draft?.claims.length && routed && !paused && !view.muted && !activeTurn && !pending && !documentBusy &&
    view.sourceRevision === draft.sourceRevision && view.speakableTurnId === draft.turnId);
  return (
    <>
      <SettingsGroup title="Session" icon={<Radio size={18} aria-hidden="true" />}
        description="Suggest shows a cited draft. Choose Speak to share a verified English answer.">
        <RowList>
          <SettingRow label="Answer language" htmlFor="live-assistant-session-language">
            <select id="live-assistant-session-language" className="input w-128" value={language}
              disabled={!ready || pending || Boolean(view)} onChange={event => setLanguage(event.target.value)}>
              <option value="auto">Automatic</option>
              <option value="en">English</option>
            </select>
          </SettingRow>
          {!view && <SettingRow label="Allow system audio for this session" htmlFor="live-assistant-listen-consent"
            description="Listen may capture audio from any app on this computer. Make sure participants agree before starting.">
            <input type="checkbox" id="live-assistant-listen-consent" checked={consent} disabled={!ready || pending || Boolean(status.listenBlock)}
              onChange={event => setConsent(event.target.checked)} />
          </SettingRow>}
        </RowList>
        <div className="flex flex-wrap gap-8">
          {!view && <>
            <button type="button" className="btn-ink btn-sm" disabled={!ready || pending || !status.routedAvailable || Boolean(status.listenBlock) || !consent}
              onClick={() => void start('routed')}>Listen</button>
            <button type="button" className="btn-ghost btn-sm" disabled={!ready || pending}
              onClick={() => void start('text-only')}>Start text-only</button>
          </>}
          {view && <>
            <button type="button" className="btn-ghost btn-sm" disabled={pending}
              onClick={() => void command(job => paused ? job.capture?.resume() ?? api.resume(job.id) : job.capture?.pause() ?? api.pause(job.id))}>
              {paused ? 'Resume' : 'Pause'}
            </button>
            <button type="button" className="btn-ghost btn-sm" disabled={!routed || pending}
              onClick={() => void command(job => api.mute(job.id, !view.muted))}>{view.muted ? 'Unmute' : 'Mute'}</button>
          </>}
          {(view || pending) && <button type="button" className="btn-ghost btn-sm" onClick={() => stop('Session stopped.')}>Stop</button>}
        </div>
        {!ready && <p className="text-caption text-graphite">Enable Live Assistant and save to start a session.</p>}
        {ready && !view && status.listenBlock && <p className="text-caption text-graphite">{messageFor(status.listenBlock)}</p>}
        {ready && status.suggestionBlock && <p className="text-caption text-graphite">{messageFor(status.suggestionBlock)}</p>}
        <p className="text-caption text-graphite" role="status">
          {view && <span className="font-medium text-ink">{routed ? 'System audio. ' : 'Text-only. '}</span>}
          {message || (view ? (paused ? 'Session paused.' : 'Session active.') : 'Session idle.')}
        </p>
        <details className="space-y-8 text-caption text-graphite">
          <summary className="cursor-pointer underline underline-offset-4 focus-visible:outline">What MeetScribe sends to Groq</summary>
          <p>Whisper receives short speech clips from Windows system audio after you choose Listen. Text-only sessions send no audio.</p>
          <p>GPT-OSS 20B receives the recognized or typed question, excerpts from selected documents, and up to two recent questions and verified answers. A second GPT-OSS 20B request checks the new draft claims against those excerpts.</p>
          <p>Orpheus receives the short verified English answer after you choose Speak.</p>
        </details>
        {view && <form className="space-y-8" onSubmit={ask}>
          <label htmlFor="live-assistant-question" className="block text-body-sm font-medium text-ink">Question</label>
          <div className="flex gap-8">
            <input id="live-assistant-question" className="input min-w-0 w-full" value={question} maxLength={2000} autoComplete="off"
              disabled={paused} onChange={event => setQuestion(event.target.value)} />
            <button type="submit" className="btn-ink btn-sm" disabled={paused || pending || Boolean(activeTurn) || documentBusy || !question.trim()}>Ask</button>
          </div>
        </form>}
        {(view || draft) && <Draft draft={draft} canSpeak={canSpeak} onSpeak={() => void command(job => api.speak(job.id, draft.turnId))} />}
      </SettingsGroup>
      <SettingsGroup title="Session documents" icon={<FileText size={18} aria-hidden="true" />}
        description="Import TXT, Markdown or text-layer PDF. Select the documents you want the current session to use.">
        <button type="button" className="btn-ghost btn-sm" disabled={!ready || documentBusy}
          onClick={() => void editDocuments(() => api.documents.import())}>Import documents</button>
        {documents.length > 0 && <RowList>
          {documents.map(doc => (
            <SettingRow key={doc.documentId} htmlFor={`live-assistant-document-${doc.documentId}`}
              label={<span className="break-all">{doc.title}</span>}
              description={doc.pageCount ? `${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'}` : doc.format === 'md' ? 'Markdown' : 'Text'}>
              <div className="flex items-center gap-8">
                <button type="button" className="btn-ghost btn-sm" aria-label={`Replace ${doc.title}`} disabled={!ready || documentBusy}
                  onClick={() => void editDocuments(() => api.documents.replace(doc.documentId, doc.versionId))}>Replace</button>
                <button type="button" className="btn-ghost btn-sm" aria-label={`Remove ${doc.title}`} disabled={!ready || documentBusy}
                  onClick={() => void editDocuments(() => api.documents.remove(doc.documentId, doc.versionId))}>Remove</button>
                <input type="checkbox" id={`live-assistant-document-${doc.documentId}`} checked={view?.sources.some(ref => matches(ref, doc)) ?? false}
                  disabled={!ready || !view || documentBusy} onChange={() => void toggleSource(doc)} />
              </div>
            </SettingRow>
          ))}
        </RowList>}
        {documentMessage && <p className="text-caption text-graphite break-words" role="status">{documentMessage}</p>}
      </SettingsGroup>
    </>
  );
}
