const { randomUUID, createHash } = require('node:crypto');
const { createBudget } = require('./budget');
const { MAX_AGE_MS, ECHO_TAIL_MS, MIN_BILLED_MS } = require('./utterance');
const { MODEL, LIMITS: SUGGEST_LIMITS, localSuggestion, languageOf, notice, remember } = require('./suggest');

const LIMITS = Object.freeze({ sessionMs: 20 * 60000, turnMs: 35000, textBytes: 2000, promptBytes: SUGGEST_LIMITS.promptBytes, completionTokens: 256, speechCharacters: 200 });
const err = code => Object.assign(new Error(code), { code });
const textFits = (value, max) => typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= max;
const NETWORK_SAMPLE = 'This is a MeetScribe speech test.';
const NETWORK_COST = Object.freeze({ ttsRequests: 1, ttsCharacters: NETWORK_SAMPLE.length });
const MINIMUM_STT_COST = Object.freeze({ sttRequests: 1, sttAudioMs: 1, sttBilledMs: MIN_BILLED_MS });

function createLiveAssistantController({
  getEnabled, isAvailable, ownerAlive, send, getMeetingKey = () => null,
  getVerifiedRoute = () => null, getAccountGrant = () => null, providers = {}, now = () => Date.now(),
  getGroqKeyConfigured = () => false, controlsVisible = () => true, corpus,
}) {
  const budget = createBudget({ getAccountGrant, now });
  let session = null;
  // A cancelled transport keeps its lease until it settles. No new dispatch overlaps it.
  let transport = null;
  let networkTest = null;

  const availability = () => !isAvailable() ? 'UNAVAILABLE' : !getEnabled() ? 'DISABLED' : null;
  function modelBlock(model) {
    if (!getGroqKeyConfigured()) return 'GROQ_KEY_REQUIRED';
    const grant = getAccountGrant();
    if (!Number.isSafeInteger(grant?.expiresAt) || grant.expiresAt <= now()) return 'CAPACITY_UNVERIFIED';
    return model !== MODEL || grant.llmModel !== model ? 'MODEL_UNVERIFIED' : null;
  }
  function emit(current, type, fields = {}) {
    if (ownerAlive(current.owner)) send(current.owner, { type, sessionId: current.id, ...fields });
  }
  function suppressPlayback(current, active) {
    current.captureSuppressed = active;
    if (!active) current.captureBlockedUntil = now() + ECHO_TAIL_MS;
    emit(current, 'capture-suppression', { active, until: current.captureBlockedUntil });
  }
  function cancelTurn(current) {
    const turn = current.turn;
    current.turn = null;
    if (!turn) return;
    clearTimeout(turn.timer);
    turn.abort.abort();
    try { turn.stopPlayback?.(); } catch { /* The route signal is already aborted. */ }
    if (turn.kind === 'speech') suppressPlayback(current, false);
  }
  function sourceState(current) {
    return { sourceRevision: current.sourceRevision, sources: current.sources.map(ref => ({ ...ref })) };
  }
  function changeSources(current, sources) {
    if (sources.length === current.sources.length && sources.every((ref, i) =>
      ref.documentId === current.sources[i].documentId && ref.versionId === current.sources[i].versionId)) return;
    current.sources = sources;
    current.sourceRevision++;
    current.listenSince = now();
    current.speech = null;
    current.history = [];
    const turnId = current.turn?.id;
    cancelTurn(current);
    emit(current, 'sources-changed', sourceState(current));
    if (turnId) emit(current, 'turn-ended', { turnId, reason: 'SOURCES_CHANGED', speakable: false });
  }
  function pause(current, reason, deniedCost = null) {
    current.state = 'paused';
    current.deniedCost = deniedCost;
    current.speech = null;
    cancelTurn(current);
    emit(current, 'paused', { reason });
  }
  function end(current, reason) {
    session = null;
    clearTimeout(current.timer);
    current.route?.signal.removeEventListener('abort', current.onRouteLost);
    current.speech = null;
    cancelTurn(current);
    emit(current, 'stopped', { reason });
  }
  function refresh() {
    if (networkTest && (!ownerAlive(networkTest.owner) || availability() || !getGroqKeyConfigured())) cancelNetworkTest();
    if (!session) return;
    if (!ownerAlive(session.owner)) end(session, 'OWNER_LOST');
    else {
      const closed = availability();
      if (closed) end(session, closed);
      else if (!controlsVisible(session.owner)) end(session, 'CONTROLS_HIDDEN');
      else if (session.route && (session.route.signal.aborted || getVerifiedRoute(session.owner)?.signal !== session.route.signal)) end(session, 'ROUTE_LOST');
      else if (now() >= session.expiresAt) end(session, 'SESSION_EXPIRED');
      else if (corpus && session.sources.length) changeSources(session, corpus.currentRefs(session.sources));
    }
  }
  function sameOwner(left, right) {
    return left.frame === right.frame && left.contents === right.contents && left.epoch === right.epoch;
  }
  function cancelNetworkTest() {
    const job = networkTest;
    networkTest = null;
    job?.abort.abort();
  }
  function owned(owner, sessionId) {
    refresh();
    const closed = availability();
    if (closed) throw err(closed);
    if (!session || session.id !== sessionId || !sameOwner(session.owner, owner)) throw err('STALE_SESSION');
    return session;
  }
  function view(current) {
    return { sessionId: current.id, mode: current.mode, state: current.state, muted: current.muted,
      expiresAt: current.expiresAt, language: current.language, captureBlockedUntil: current.captureBlockedUntil,
      activeTurnId: current.turn?.id ?? null, speakableTurnId: speakableTurnId(current), ...sourceState(current) };
  }
  function ready(current) {
    if (current.state !== 'active') throw err('PAUSED');
    if (current.turn || transport) throw err('BUSY');
    if (budget.retryAt()) {
      pause(current, 'RATE_LIMITED');
      throw err('RATE_LIMITED');
    }
  }
  function currentTurn(current, turn) {
    refresh();
    if (session !== current || current.turn !== turn || current.sourceRevision !== turn.sourceRevision || turn.abort.signal.aborted) throw err('CANCELLED');
    if (now() >= turn.expiresAt) {
      cancelTurn(current);
      emit(current, 'turn-ended', { turnId: turn.id, reason: 'TURN_TIMEOUT' });
      throw err('CANCELLED');
    }
  }
  async function dispatch(current, turn, cost, call) {
    currentTurn(current, turn);
    const denied = budget.reserve(cost);
    if (denied) {
      pause(current, denied, cost);
      throw err('CANCELLED');
    }
    transport = turn;
    try {
      const result = await call(turn.abort.signal);
      currentTurn(current, turn);
      return result;
    } catch (error) {
      if (error?.status === 429 || error?.code === 'RATE_LIMITED') {
        budget.rateLimit(error.retryAfterMs);
        if (session?.state === 'active') pause(session, 'RATE_LIMITED');
        throw err('CANCELLED');
      }
      if (session === current && current.turn === turn &&
          (['MODEL_UNAVAILABLE', 'GROQ_KEY_REQUIRED', 'GROQ_ACCESS_DENIED'].includes(error?.code) || [401, 403, 404].includes(error?.status))) {
        pause(current, error.code || (error.status === 404 ? 'MODEL_UNAVAILABLE' : 'GROQ_ACCESS_DENIED'));
        throw err('CANCELLED');
      }
      throw error;
    } finally {
      transport = null;
    }
  }
  function launch(current, kind, run) {
    const turn = { id: randomUUID(), kind, sourceRevision: current.sourceRevision, abort: new AbortController(),
      expiresAt: Math.min(now() + LIMITS.turnMs, current.expiresAt) };
    current.turn = turn;
    turn.timer = setTimeout(() => {
      if (current.turn !== turn) return;
      cancelTurn(current);
      emit(current, 'turn-ended', { turnId: turn.id, reason: 'TURN_TIMEOUT' });
    }, turn.expiresAt - now());
    turn.timer.unref?.();
    if (kind === 'speech') suppressPlayback(current, true);
    emit(current, 'turn-started', { turnId: turn.id, kind });
    async function execute() {
      let reason = 'COMPLETED';
      try {
        currentTurn(current, turn);
        await run(turn);
        currentTurn(current, turn);
      } catch (error) {
        reason = ['NO_SPEECH', 'NO_EVIDENCE', 'TIMEOUT', 'INVALID_DRAFT', 'DOCUMENT_CHANGED'].includes(error?.code) ? error.code : 'PROVIDER_FAILED';
      } finally {
        if (session === current && current.turn === turn) {
          current.turn = null;
          clearTimeout(turn.timer);
          if (kind === 'speech') suppressPlayback(current, false);
          emit(current, 'turn-ended', { turnId: turn.id, reason, speakable: speakableTurnId(current) === turn.id });
        }
      }
    }
    void execute();
    return { turnId: turn.id, expiresAt: turn.expiresAt };
  }
  const routeCanSpeak = current => Boolean(current.route && providers.synthesize &&
    typeof current.route.play === 'function' && typeof current.route.stopPlayback === 'function');
  const speakableTurnId = current => routeCanSpeak(current) && !current.muted ? current.speech?.answerTurnId ?? null : null;

  function verifyCitations(current, claims) {
    for (const { citation } of claims) {
      const { documentId, versionId, passageId, title, page, section, start, quote } = citation;
      if (!current.sources.some(ref => ref.documentId === documentId && ref.versionId === versionId)) throw err('DOCUMENT_CHANGED');
      const source = corpus.resolve({ documentId, versionId }, passageId);
      if (source.title !== title || source.locator.page !== page || source.locator.section !== section ||
          start < source.locator.start || !source.excerpt.startsWith(quote, start - source.locator.start)) throw err('DOCUMENT_CHANGED');
    }
  }

  function askModel(current, turn, plan, model) {
    const { systemPrompt, userPrompt, accept } = plan;
    if (typeof systemPrompt !== 'string' || typeof accept !== 'function' || !textFits(userPrompt, LIMITS.promptBytes) ||
        Buffer.byteLength(systemPrompt) + Buffer.byteLength(userPrompt) > LIMITS.promptBytes) throw err('INVALID_PLAN');
    if (model) {
      const blocked = modelBlock(model);
      if (blocked) { pause(current, blocked); throw err('CANCELLED'); }
    }
    const request = { systemPrompt, userPrompt, maxTokens: model ? SUGGEST_LIMITS.completionTokens : LIMITS.completionTokens,
      maxResponseBytes: SUGGEST_LIMITS.responseBytes, ...(model ? { model } : {}) };
    const cost = { llmRequests: 1, llmTokens: Buffer.byteLength(JSON.stringify(request)) + 256 + request.maxTokens };
    return dispatch(current, turn, cost, signal => providers.generate({ ...request, signal }));
  }

  function publishDraft(current, turn, result) {
    currentTurn(current, turn);
    verifyCitations(current, result.claims);
    emit(current, 'draft', { turnId: turn.id, sourceRevision: turn.sourceRevision, ...result });
  }

  function acceptUtterance(current, input) {
    const time = now();
    if (time - input.capturedAt >= MAX_AGE_MS || input.capturedAt > time + 250 || input.capturedAt < current.listenSince) {
      throw err('UTTERANCE_EXPIRED');
    }
    if (current.captureSuppressed || (current.captureBlockedUntil && input.capturedAt - input.audioMs < current.captureBlockedUntil)) {
      throw err('PLAYBACK_SUPPRESSED');
    }
    const hash = createHash('sha256').update(input.audio).digest('hex');
    for (const [key, expires] of current.recentClips) if (expires <= time) current.recentClips.delete(key);
    if (current.utterances.has(input.utteranceId) || current.recentClips.has(hash)) throw err('DUPLICATE_UTTERANCE');
    if (current.utterances.size >= 128) throw err('BUDGET_EXHAUSTED');
    current.utterances.add(input.utteranceId);
    current.recentClips.set(hash, time + MAX_AGE_MS);
  }

  return {
    refresh,
    status(owner) {
      refresh();
      const groqKeyConfigured = isAvailable() && getGroqKeyConfigured();
      const closed = availability();
      const routedAvailable = !closed && getVerifiedRoute(owner)?.signal?.aborted === false;
      return { available: isAvailable(), enabled: getEnabled(), retryAt: budget.retryAt(), sttUsage: budget.sttUsage(),
        groqKeyConfigured,
        suggestionBlock: closed || modelBlock(MODEL) || budget.check({ llmRequests: 1, llmTokens: 1 }),
        listenBlock: closed || (!routedAvailable ? 'ROUTE_UNVERIFIED' : null) ||
          (!providers.transcribe ? 'PROVIDER_UNAVAILABLE' : null) || budget.check(MINIMUM_STT_COST),
        networkTestBlock: closed || (!groqKeyConfigured ? 'GROQ_KEY_REQUIRED' : null) ||
          (!providers.synthesize ? 'PROVIDER_UNAVAILABLE' : null) || budget.check(NETWORK_COST),
        routedAvailable,
        session: session && sameOwner(session.owner, owner) ? view(session) : null };
    },
    start(owner, mode, language, acknowledgeAllSystem) {
      refresh();
      const closed = availability();
      if (closed) throw err(closed);
      if (!ownerAlive(owner)) throw err('FORBIDDEN');
      if (!controlsVisible(owner)) throw err('CONTROLS_HIDDEN');
      if (session || transport) throw err('BUSY');
      if (budget.retryAt()) throw err('RATE_LIMITED');
      const route = mode === 'routed' ? getVerifiedRoute(owner) : null;
      if (mode === 'routed' && (!route || route.signal?.aborted !== false)) throw err('ROUTE_UNVERIFIED');
      if (mode === 'routed' && !acknowledgeAllSystem) throw err('CAPTURE_CONSENT_REQUIRED');
      if (mode === 'routed') {
        if (!providers.transcribe) throw err('PROVIDER_UNAVAILABLE');
        const denied = budget.check(MINIMUM_STT_COST);
        if (denied) throw err(denied);
      }
      const current = { id: randomUUID(), owner, mode, language, route, meetingKey: getMeetingKey(), listenSince: now(),
        captureSuppressed: false, captureBlockedUntil: 0, utterances: new Set(), recentClips: new Map(),
        state: 'active', muted: true, speechEpoch: 0, turn: null, speech: null, expiresAt: now() + LIMITS.sessionMs,
        sources: [], sourceRevision: 0, history: [] };
      session = current;
      current.onRouteLost = () => { if (session === current) end(current, 'ROUTE_LOST'); };
      route?.signal.addEventListener('abort', current.onRouteLost, { once: true });
      current.timer = setTimeout(() => { if (session === current) end(current, 'SESSION_EXPIRED'); }, LIMITS.sessionMs);
      current.timer.unref?.();
      emit(current, 'started', { mode, muted: true, expiresAt: current.expiresAt });
      return view(current);
    },
    async selectSources(owner, id, refs) {
      owned(owner, id);
      await corpus.list();
      const current = owned(owner, id);
      changeSources(current, corpus.validateSelection(refs));
      return sourceState(current);
    },
    retrieveSources(owner, id, question) {
      const current = owned(owner, id);
      return { sourceRevision: current.sourceRevision, passages: corpus.retrieve(current.sources, question) };
    },
    resolveSource(owner, id, ref, passageId) {
      const current = owned(owner, id);
      if (!current.sources.some(item => item.documentId === ref.documentId && item.versionId === ref.versionId)) throw err('DOCUMENT_CHANGED');
      return { sourceRevision: current.sourceRevision, passage: corpus.resolve(ref, passageId) };
    },
    pause(owner, id) { const current = owned(owner, id); if (current.state !== 'paused') pause(current, 'USER_PAUSE'); },
    resume(owner, id) {
      const current = owned(owner, id);
      if (current.state !== 'paused') return view(current);
      if (transport) throw err('BUSY');
      const denied = budget.check(current.deniedCost || (current.mode === 'routed' ? MINIMUM_STT_COST : {}));
      if (denied) throw err(denied);
      current.state = 'active';
      current.listenSince = now();
      current.deniedCost = null;
      emit(current, 'resumed');
      return view(current);
    },
    stop(owner, id) { end(owned(owner, id), 'USER_STOP'); },
    loss(owner, id, reason) { end(owned(owner, id), reason); },
    mute(owner, id, muted) {
      const current = owned(owner, id);
      current.muted = muted;
      if (muted) {
        current.speechEpoch++;
        current.speech = null;
        if (current.turn?.kind === 'speech') cancelTurn(current);
      }
      emit(current, 'mute-changed', { muted, speakableTurnId: speakableTurnId(current) });
    },
    submit(owner, id, readInput) {
      const current = owned(owner, id);
      ready(current);
      const input = readInput(current.mode);
      const answerAvailable = providers.prepareAnswer && providers.generate;
      if (input.audio ? !providers.transcribe : !answerAvailable) throw err('PROVIDER_UNAVAILABLE');
      if (input.audio) acceptUtterance(current, input);
      current.speech = null;
      const speechEpoch = current.speechEpoch;
      return launch(current, 'answer', async turn => {
        let question = input.text;
        if (input.audio) {
          const sttCost = { sttRequests: 1, sttAudioMs: input.audioMs, sttBilledMs: Math.max(MIN_BILLED_MS, input.audioMs) };
          question = await dispatch(current, turn, sttCost, signal => providers.transcribe({ audio: input.audio, language: current.language, signal }));
          currentTurn(current, turn);
        }
        if (typeof question === 'string' && !question.trim()) throw err('NO_SPEECH');
        if (!textFits(question, LIMITS.textBytes)) throw err('INVALID_TRANSCRIPT');
        if (!answerAvailable) return; // Stage 06 can transcribe before the answer provider is wired.
        const local = corpus && localSuggestion(question, current.language, Boolean(input.text));
        if (local) { publishDraft(current, turn, local); return; }
        const passages = corpus?.retrieve(current.sources, question);
        if (passages?.length === 0) {
          publishDraft(current, turn, notice(languageOf(question, current.language), 'no-evidence'));
          throw err('NO_EVIDENCE');
        }
        const evidence = passages && { sourceRevision: turn.sourceRevision, passages };
        const plan = providers.prepareAnswer(question, turn.abort.signal, evidence, { sessionLanguage: current.language,
          history: current.history, somePassage: predicate => corpus?.somePassage(current.sources, predicate) });
        if (!plan) return;
        if (plan.result) { publishDraft(current, turn, plan.result); return; }
        const generated = await askModel(current, turn, plan, plan.model);
        currentTurn(current, turn);
        let accepted = plan.accept(generated);
        if (accepted?.verify) {
          const audited = await askModel(current, turn, accepted.verify, plan.model);
          currentTurn(current, turn);
          accepted = accepted.verify.accept(audited);
        }
        if (accepted?.result) {
          publishDraft(current, turn, accepted.result);
          if (accepted.result.claims.length) current.history = remember(current.history, question, accepted.result.claims);
        }
        if (speechEpoch === current.speechEpoch && routeCanSpeak(current) &&
            typeof accepted?.speechText === 'string' && accepted.speechText.trim() && accepted.speechText.length <= LIMITS.speechCharacters) {
          current.speech = { answerTurnId: turn.id, sourceRevision: turn.sourceRevision, text: accepted.speechText, claims: accepted.result?.claims ?? [] };
        }
      });
    },
    speak(owner, id, answerTurnId) {
      const current = owned(owner, id);
      ready(current);
      if (!routeCanSpeak(current) || current.muted) throw err('SPEECH_UNAVAILABLE');
      if (current.speech?.answerTurnId !== answerTurnId || current.speech.sourceRevision !== current.sourceRevision) throw err('STALE_TURN');
      const { text, claims } = current.speech;
      verifyCitations(current, claims);
      current.speech = null;
      return launch(current, 'speech', async turn => {
        const wav = await dispatch(current, turn, { ttsRequests: 1, ttsCharacters: text.length },
          signal => providers.synthesize({ text, signal }));
        currentTurn(current, turn);
        verifyCitations(current, claims);
        turn.stopPlayback = () => current.route.stopPlayback();
        transport = turn;
        try { await current.route.play(wav, { signal: turn.abort.signal }); }
        finally { transport = null; }
      });
    },
    async testOrpheus(owner, id, voice) {
      refresh();
      const closed = availability();
      if (closed) throw err(closed);
      if (session || transport) throw err('BUSY');
      if (!getGroqKeyConfigured()) throw err('GROQ_KEY_REQUIRED');
      if (!providers.synthesize) throw err('PROVIDER_UNAVAILABLE');
      const denied = budget.reserve(NETWORK_COST);
      if (denied) throw err(denied);
      const job = { id, owner, abort: new AbortController() };
      networkTest = transport = job;
      let timedOut = false;
      const deadline = setTimeout(() => { timedOut = true; job.abort.abort(); }, 30000);
      deadline.unref?.();
      const cancelled = new Promise((_, reject) => job.abort.signal.addEventListener('abort', () =>
        reject(err(timedOut ? 'TIMEOUT' : 'CANCELLED')), { once: true }));
      const request = (async () => {
        try {
          await providers.synthesize({ text: NETWORK_SAMPLE, voice, signal: job.abort.signal });
        } catch (error) {
          if (error?.status === 429 || error?.code === 'RATE_LIMITED') {
            budget.rateLimit(error.retryAfterMs);
            throw err('RATE_LIMITED');
          }
          if (error?.status === 401 || error?.status === 403) throw err('GROQ_ACCESS_DENIED');
          throw err(error?.code === 'TIMEOUT' ? 'TIMEOUT' : 'PROVIDER_FAILED');
        } finally { transport = null; }
      })();
      try {
        await Promise.race([request, cancelled]);
        if (!ownerAlive(owner) || availability() || networkTest !== job || job.abort.signal.aborted) throw err('CANCELLED');
        return { network: 'passed' };
      } finally {
        clearTimeout(deadline);
        if (networkTest === job) networkTest = null;
      }
    },
    cancelTest(owner, id) {
      if (networkTest?.id === id && sameOwner(networkTest.owner, owner)) cancelNetworkTest();
    },
    invalidate(owner) {
      if (networkTest && sameOwner(networkTest.owner, owner)) cancelNetworkTest();
      if (session && sameOwner(session.owner, owner)) end(session, 'OWNER_LOST');
    },
    controlsHidden(owner) {
      if (session && sameOwner(session.owner, owner)) end(session, 'CONTROLS_HIDDEN');
    },
    meetingEnded(key) { if (session && key && session.meetingKey === key) end(session, 'CALL_ENDED'); },
    dispose() { cancelNetworkTest(); if (session) end(session, 'QUIT'); },
  };
}

module.exports = { createLiveAssistantController, LIMITS };
