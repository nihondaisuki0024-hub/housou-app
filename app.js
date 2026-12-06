(() => {
  'use strict';

  const ECHO_PRESETS = {
    none: { wet: 0.0, feedback: 0.0, delay: 0.15 },
    low: { wet: 0.3, feedback: 0.22, delay: 0.18 },
    mid: { wet: 0.5, feedback: 0.38, delay: 0.25 },
    high: { wet: 0.72, feedback: 0.5, delay: 0.33 }
  };

  const MAX_RECORD_SECONDS = 60;
  const BLUETOOTH_MIC_RE = /(bluetooth|hands[- ]?free|headset|earbud|airpods|buds|sco|hfp)/i;
  const BUILTIN_MIC_RE = /(built[- ]?in|internal|phone|bottom|front|rear|speakerphone|default)/i;

  // DOM Elements
  const statusCard = document.getElementById('statusCard');
  const statusText = document.getElementById('statusText');
  const meterBars = Array.from(document.querySelectorAll('#meterBars .meter-bar'));

  const alertBanner = document.getElementById('alertBanner');
  const alertText = document.getElementById('alertText');
  const alertClose = document.getElementById('alertClose');

  const micToggleBtn = document.getElementById('micToggleBtn');
  const micBtnEmoji = document.getElementById('micBtnEmoji');
  const micBtnLabel = document.getElementById('micBtnLabel');
  const micBtnSub = document.getElementById('micBtnSub');

  const chimePinponBtn = document.getElementById('chimePinponBtn');
  const chimeSchoolBtn = document.getElementById('chimeSchoolBtn');
  const echoButtons = Array.from(document.querySelectorAll('.btn-echo'));

  const recStatusBadge = document.getElementById('recStatusBadge');
  const recordBtn = document.getElementById('recordBtn');
  const recordBtnIcon = document.getElementById('recordBtnIcon');
  const recordBtnLabel = document.getElementById('recordBtnLabel');
  const recordBtnSub = document.getElementById('recordBtnSub');

  const playBtn = document.getElementById('playBtn');
  const playBtnIcon = document.getElementById('playBtnIcon');
  const playBtnLabel = document.getElementById('playBtnLabel');
  const playBtnSub = document.getElementById('playBtnSub');

  const parentHelpBtn = document.getElementById('parentHelpBtn');
  const helpModal = document.getElementById('helpModal');
  const closeHelpBtn = document.getElementById('closeHelpBtn');
  const installBox = document.getElementById('installBox');
  const installAppBtn = document.getElementById('installAppBtn');

  // Audio Graph State
  let audioCtx = null;
  let masterGain = null;
  let compressor = null;
  let echoSendGain = null;
  let delayNode = null;
  let lowpassFilter = null;
  let feedbackGain = null;
  let wetGain = null;

  let currentEchoKey = 'low';

  // Live Mic State
  let isLive = false;
  let liveStream = null;
  let liveSourceNode = null;
  let micGainNode = null;
  let analyserNode = null;
  let meterRafId = null;

  // Chime State
  let chimeVisualTimers = [];

  // Record & Playback State
  let isRecording = false;
  let mediaRecorder = null;
  let recordStream = null;
  let recordedChunks = [];
  let recordSeconds = 0;
  let recordTimerId = null;

  let recordedBlob = null;
  let recordedAudioBuffer = null;
  let recordedObjectUrl = null;
  let recordedDurationSec = 0;

  let isPlaying = false;
  let playbackSourceNode = null;
  let fallbackAudioEl = null;

  // PWA Install Prompt
  let deferredInstallPrompt = null;

  function showAlert(message) {
    alertText.textContent = message;
    alertBanner.hidden = false;
  }

  function hideAlert() {
    alertBanner.hidden = true;
    alertText.textContent = '';
  }

  function ensureAudioGraph() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      throw new Error('NO_WEB_AUDIO');
    }

    if (!audioCtx) {
      audioCtx = new AudioContextClass({ latencyHint: 'interactive' });

      masterGain = audioCtx.createGain();
      masterGain.gain.value = 1.0;

      compressor = audioCtx.createDynamicsCompressor();
      compressor.threshold.value = -14;
      compressor.knee.value = 18;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.2;

      echoSendGain = audioCtx.createGain();
      echoSendGain.gain.value = 1.0;

      delayNode = audioCtx.createDelay(1.0);
      lowpassFilter = audioCtx.createBiquadFilter();
      lowpassFilter.type = 'lowpass';
      lowpassFilter.frequency.value = 2400;

      feedbackGain = audioCtx.createGain();
      wetGain = audioCtx.createGain();

      // Master -> Compressor -> Destination
      masterGain.connect(compressor);
      compressor.connect(audioCtx.destination);

      // Echo bus: echoSendGain -> delay -> lowpass -> feedback -> delay
      //                                         \-> wetGain -> masterGain
      echoSendGain.connect(delayNode);
      delayNode.connect(lowpassFilter);
      lowpassFilter.connect(feedbackGain);
      feedbackGain.connect(delayNode);
      lowpassFilter.connect(wetGain);
      wetGain.connect(masterGain);

      applyEchoPreset(currentEchoKey, true);
    }

    if (audioCtx.state === 'suspended') {
      return audioCtx.resume().then(() => audioCtx);
    }
    return Promise.resolve(audioCtx);
  }

  function applyEchoPreset(presetKey, immediate = false) {
    const preset = ECHO_PRESETS[presetKey] || ECHO_PRESETS.low;
    currentEchoKey = presetKey;

    echoButtons.forEach((btn) => {
      const active = btn.dataset.echo === presetKey;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    if (!audioCtx) return;

    const now = audioCtx.currentTime;
    const safeFeedback = Math.min(preset.feedback, 0.52);

    if (immediate) {
      delayNode.delayTime.setValueAtTime(preset.delay, now);
      feedbackGain.gain.setValueAtTime(safeFeedback, now);
      wetGain.gain.setValueAtTime(preset.wet, now);
    } else {
      delayNode.delayTime.setTargetAtTime(preset.delay, now, 0.04);
      feedbackGain.gain.setTargetAtTime(safeFeedback, now, 0.04);
      wetGain.gain.setTargetAtTime(preset.wet, now, 0.04);
    }
  }

  function updateStatusUI() {
    statusCard.classList.remove('is-live', 'is-recording', 'is-playing');

    if (isLive) {
      statusCard.classList.add('is-live');
      statusText.textContent = 'ほうそうちゅう！';
    } else if (isRecording) {
      statusCard.classList.add('is-recording');
      statusText.textContent = `ろくおんちゅう（${recordSeconds}びょう）`;
    } else if (isPlaying) {
      statusCard.classList.add('is-playing');
      statusText.textContent = 'ろくおんを ながしているよ';
    } else {
      statusText.textContent = 'おやすみちゅう';
    }
  }

  function resetMeter() {
    meterBars.forEach((bar) => {
      bar.classList.remove('is-lit', 'is-mid', 'is-high');
    });
  }

  function startMeterLoop() {
    if (!analyserNode) return;
    const data = new Uint8Array(analyserNode.frequencyBinCount);

    const tick = () => {
      if (!isLive || !analyserNode) {
        resetMeter();
        return;
      }

      analyserNode.getByteTimeDomainData(data);
      let sumSq = 0;
      for (let i = 0; i < data.length; i += 1) {
        const centered = (data[i] - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / data.length);
      const level = Math.min(1, rms * 4.5);
      const litCount = Math.round(level * meterBars.length);

      meterBars.forEach((bar, index) => {
        const lit = index < litCount;
        bar.classList.toggle('is-lit', lit);
        bar.classList.toggle('is-mid', lit && index >= 6 && index < 8);
        bar.classList.toggle('is-high', lit && index >= 8);
      });

      meterRafId = requestAnimationFrame(tick);
    };

    cancelAnimationFrame(meterRafId);
    meterRafId = requestAnimationFrame(tick);
  }

  function describeMicError(err) {
    if (!window.isSecureContext) {
      return 'マイクをつかうには HTTPS のページでひらくひつようがあります。';
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return 'このブラウザでは マイクがつかえません。Chromeでひらいてみてね。';
    }
    if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
      return 'マイクが きょかされていません。ブラウザのせっていで マイクをONにしてね。';
    }
    if (err && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError')) {
      return 'マイクが みつかりませんでした。';
    }
    return 'マイクのじゅんびに しっぱいしました。もういちどおしてね。';
  }

  async function findPreferredPhoneMicId() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return null;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput');
      if (inputs.length <= 1) return null;

      const explicitBuiltin = inputs.find(
        (d) => d.label && BUILTIN_MIC_RE.test(d.label) && !BLUETOOTH_MIC_RE.test(d.label)
      );
      if (explicitBuiltin && explicitBuiltin.deviceId) {
        return explicitBuiltin.deviceId;
      }

      const nonBluetooth = inputs.find((d) => d.label && !BLUETOOTH_MIC_RE.test(d.label));
      if (nonBluetooth && nonBluetooth.deviceId) {
        return nonBluetooth.deviceId;
      }
    } catch (_) {
      // Ignore device enumeration errors and fall back to default constraints
    }
    return null;
  }

  async function requestMicStream(preferRawAudio) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('NO_MEDIA_DEVICES');
    }

    const preferredDeviceId = await findPreferredPhoneMicId();
    const audioConfig = {
      echoCancellation: !preferRawAudio ? true : false,
      noiseSuppression: !preferRawAudio ? true : false,
      autoGainControl: !preferRawAudio ? true : false
    };

    if (preferredDeviceId) {
      audioConfig.deviceId = { ideal: preferredDeviceId };
    }

    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: audioConfig,
        video: false
      });
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        throw err;
      }
      return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
  }

  async function startLiveMic() {
    hideAlert();
    if (isRecording) {
      stopRecording();
    }
    if (isPlaying) {
      stopPlayback();
    }

    try {
      await ensureAudioGraph();
      const stream = await requestMicStream(true);

      liveStream = stream;
      liveSourceNode = audioCtx.createMediaStreamSource(stream);
      micGainNode = audioCtx.createGain();
      micGainNode.gain.value = 1.0;

      analyserNode = audioCtx.createAnalyser();
      analyserNode.fftSize = 256;

      // MediaStreamAudioSourceNode -> micGain -> analyser -> masterGain & echoSendGain
      liveSourceNode.connect(micGainNode);
      micGainNode.connect(analyserNode);
      analyserNode.connect(masterGain);
      analyserNode.connect(echoSendGain);

      isLive = true;
      micToggleBtn.classList.add('is-live');
      micToggleBtn.setAttribute('aria-pressed', 'true');
      micBtnEmoji.textContent = '⏹️';
      micBtnLabel.textContent = 'とめる';
      micBtnSub.textContent = 'いま ほうそうちゅうだよ';

      updateStatusUI();
      startMeterLoop();
    } catch (err) {
      stopLiveMic();
      showAlert(describeMicError(err));
    }
  }

  function stopLiveMic() {
    isLive = false;
    cancelAnimationFrame(meterRafId);
    meterRafId = null;
    resetMeter();

    if (liveSourceNode) {
      try {
        liveSourceNode.disconnect();
      } catch (_) {}
      liveSourceNode = null;
    }
    if (micGainNode) {
      try {
        micGainNode.disconnect();
      } catch (_) {}
      micGainNode = null;
    }
    if (analyserNode) {
      try {
        analyserNode.disconnect();
      } catch (_) {}
      analyserNode = null;
    }
    if (liveStream) {
      liveStream.getTracks().forEach((track) => track.stop());
      liveStream = null;
    }

    micToggleBtn.classList.remove('is-live');
    micToggleBtn.setAttribute('aria-pressed', 'false');
    micBtnEmoji.textContent = '🎤';
    micBtnLabel.textContent = 'ほうそう スタート';
    micBtnSub.textContent = 'おして はなしてね';
    updateStatusUI();
  }

  // Synthesized Bell Chimes
  function scheduleBellNote(freq, startTime, durationSec, peakGain = 0.38) {
    const osc1 = audioCtx.createOscillator();
    const osc2 = audioCtx.createOscillator();
    const noteGain = audioCtx.createGain();

    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(freq, startTime);

    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2, startTime);

    const osc2Gain = audioCtx.createGain();
    osc2Gain.gain.setValueAtTime(0.22, startTime);

    noteGain.gain.setValueAtTime(0.0001, startTime);
    noteGain.gain.linearRampToValueAtTime(peakGain, startTime + 0.015);
    noteGain.gain.exponentialRampToValueAtTime(0.0008, startTime + durationSec);

    osc1.connect(noteGain);
    osc2.connect(osc2Gain);
    osc2Gain.connect(noteGain);

    noteGain.connect(masterGain);
    noteGain.connect(echoSendGain);

    osc1.start(startTime);
    osc2.start(startTime);
    osc1.stop(startTime + durationSec + 0.05);
    osc2.stop(startTime + durationSec + 0.05);
  }

  function clearChimeVisuals() {
    chimeVisualTimers.forEach((id) => clearTimeout(id));
    chimeVisualTimers = [];
    chimePinponBtn.classList.remove('is-ringing');
    chimeSchoolBtn.classList.remove('is-ringing');
  }

  async function playChime(type) {
    hideAlert();
    try {
      await ensureAudioGraph();
    } catch (_) {
      showAlert('おとをだす じゅんびに しっぱいしました。');
      return;
    }

    clearChimeVisuals();
    const now = audioCtx.currentTime + 0.02;

    if (type === 'pinpon') {
      chimePinponBtn.classList.add('is-ringing');
      const notes = [
        { freq: 698.46, offset: 0.0, dur: 0.7 },   // F5
        { freq: 880.0, offset: 0.36, dur: 0.7 },   // A5
        { freq: 783.99, offset: 0.72, dur: 0.7 },  // G5
        { freq: 523.25, offset: 1.08, dur: 1.6 }   // C5
      ];
      notes.forEach((n) => scheduleBellNote(n.freq, now + n.offset, n.dur, 0.36));
      chimeVisualTimers.push(
        setTimeout(() => chimePinponBtn.classList.remove('is-ringing'), 2200)
      );
    } else {
      chimeSchoolBtn.classList.add('is-ringing');
      const notes = [
        { freq: 659.25, offset: 0.0, dur: 0.75 },  // E5
        { freq: 523.25, offset: 0.42, dur: 0.75 }, // C5
        { freq: 587.33, offset: 0.84, dur: 0.75 }, // D5
        { freq: 392.0, offset: 1.26, dur: 1.15 },  // G4
        { freq: 392.0, offset: 2.15, dur: 0.75 },  // G4
        { freq: 587.33, offset: 2.57, dur: 0.75 }, // D5
        { freq: 659.25, offset: 2.99, dur: 0.75 }, // E5
        { freq: 523.25, offset: 3.41, dur: 1.55 }  // C5
      ];
      notes.forEach((n) => scheduleBellNote(n.freq, now + n.offset, n.dur, 0.34));
      chimeVisualTimers.push(
        setTimeout(() => chimeSchoolBtn.classList.remove('is-ringing'), 4500)
      );
    }
  }

  // Record & Playback
  function pickSupportedRecorderMimeType() {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) {
      return '';
    }
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
  }

  async function startRecording() {
    hideAlert();
    if (typeof MediaRecorder === 'undefined') {
      showAlert('このブラウザでは ろくおんが つかえません。');
      return;
    }

    if (isLive) {
      stopLiveMic();
    }
    if (isPlaying) {
      stopPlayback();
    }

    try {
      await ensureAudioGraph();
      const stream = await requestMicStream(false);
      recordStream = stream;
      recordedChunks = [];
      recordSeconds = 0;

      const mimeType = pickSupportedRecorderMimeType();
      mediaRecorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          recordedChunks.push(event.data);
        }
      };

      mediaRecorder.onstop = handleRecordingFinished;
      mediaRecorder.start(250);

      isRecording = true;
      recordBtn.classList.add('is-recording');
      recordBtn.setAttribute('aria-pressed', 'true');
      recordBtnIcon.textContent = '⏹️';
      recordBtnLabel.textContent = 'ろくおん とめる';
      recordBtnSub.textContent = '0びょう';

      recStatusBadge.textContent = '0びょう ろくおんちゅう';
      recStatusBadge.classList.remove('is-ready');
      recStatusBadge.classList.add('is-recording');
      playBtn.disabled = true;

      updateStatusUI();

      clearInterval(recordTimerId);
      recordTimerId = setInterval(() => {
        recordSeconds += 1;
        recordBtnSub.textContent = `${recordSeconds}びょう`;
        recStatusBadge.textContent = `${recordSeconds}びょう ろくおんちゅう`;
        updateStatusUI();

        if (recordSeconds >= MAX_RECORD_SECONDS) {
          stopRecording();
        }
      }, 1000);
    } catch (err) {
      cleanupRecordStream();
      showAlert(describeMicError(err));
    }
  }

  function cleanupRecordStream() {
    if (recordStream) {
      recordStream.getTracks().forEach((track) => track.stop());
      recordStream = null;
    }
  }

  function stopRecording() {
    clearInterval(recordTimerId);
    recordTimerId = null;

    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
    } else {
      cleanupRecordStream();
      isRecording = false;
      updateRecordButtonIdle();
      updateStatusUI();
    }
  }

  function updateRecordButtonIdle() {
    recordBtn.classList.remove('is-recording');
    recordBtn.setAttribute('aria-pressed', 'false');
    recordBtnIcon.textContent = '🔴';
    recordBtnLabel.textContent = 'ろくおん';
    recordBtnSub.textContent = recordedBlob ? 'とりなおす' : 'こえをとる';
  }

  async function handleRecordingFinished() {
    isRecording = false;
    cleanupRecordStream();

    const finalSeconds = Math.max(1, recordSeconds);
    const recorderMime = (mediaRecorder && mediaRecorder.mimeType) || 'audio/webm';
    mediaRecorder = null;

    if (recordedChunks.length === 0) {
      updateRecordButtonIdle();
      updateStatusUI();
      showAlert('こえが うまく とれませんでした。もういちど ろくおんしてみてね。');
      return;
    }

    if (recordedObjectUrl) {
      URL.revokeObjectURL(recordedObjectUrl);
      recordedObjectUrl = null;
    }

    recordedBlob = new Blob(recordedChunks, { type: recorderMime });
    recordedObjectUrl = URL.createObjectURL(recordedBlob);
    recordedAudioBuffer = null;
    recordedDurationSec = finalSeconds;

    try {
      await ensureAudioGraph();
      const arrayBuf = await recordedBlob.arrayBuffer();
      const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
      recordedAudioBuffer = decoded;
      recordedDurationSec = Math.max(1, Math.round(decoded.duration));
    } catch (_) {
      // Fallback to Blob URL playback if decodeAudioData is unsupported for this codec
      recordedAudioBuffer = null;
    }

    recStatusBadge.textContent = `${recordedDurationSec}びょう あるよ`;
    recStatusBadge.classList.remove('is-recording');
    recStatusBadge.classList.add('is-ready');

    playBtn.disabled = false;
    playBtnSub.textContent = `${recordedDurationSec}びょう をながす`;

    updateRecordButtonIdle();
    updateStatusUI();
  }

  async function startPlayback() {
    hideAlert();
    if (!recordedBlob) return;

    if (isLive) {
      stopLiveMic();
    }
    if (isRecording) {
      stopRecording();
    }

    try {
      await ensureAudioGraph();
    } catch (_) {
      showAlert('おとをだす じゅんびに しっぱいしました。');
      return;
    }

    isPlaying = true;
    playBtn.classList.add('is-playing');
    playBtn.setAttribute('aria-pressed', 'true');
    playBtnIcon.textContent = '⏹️';
    playBtnLabel.textContent = 'とめる';
    playBtnSub.textContent = 'さいせいちゅう';
    updateStatusUI();

    if (recordedAudioBuffer) {
      const source = audioCtx.createBufferSource();
      source.buffer = recordedAudioBuffer;
      source.connect(masterGain);
      source.connect(echoSendGain);
      playbackSourceNode = source;

      source.onended = () => {
        if (playbackSourceNode === source) {
          stopPlayback();
        }
      };
      source.start(0);
    } else if (recordedObjectUrl) {
      const audio = new Audio(recordedObjectUrl);
      fallbackAudioEl = audio;
      audio.onended = () => {
        if (fallbackAudioEl === audio) {
          stopPlayback();
        }
      };
      audio.onerror = () => {
        stopPlayback();
        showAlert('ろくおんを さいせいできませんでした。');
      };
      audio.play().catch(() => {
        stopPlayback();
        showAlert('ろくおんを さいせいできませんでした。');
      });
    } else {
      stopPlayback();
    }
  }

  function stopPlayback() {
    isPlaying = false;

    if (playbackSourceNode) {
      try {
        playbackSourceNode.onended = null;
        playbackSourceNode.stop();
        playbackSourceNode.disconnect();
      } catch (_) {}
      playbackSourceNode = null;
    }

    if (fallbackAudioEl) {
      try {
        fallbackAudioEl.pause();
        fallbackAudioEl.currentTime = 0;
      } catch (_) {}
      fallbackAudioEl = null;
    }

    playBtn.classList.remove('is-playing');
    playBtn.setAttribute('aria-pressed', 'false');
    playBtnIcon.textContent = '▶️';
    playBtnLabel.textContent = 'さいせい';
    playBtnSub.textContent = recordedBlob
      ? `${recordedDurationSec}びょう をながす`
      : 'とってから おしてね';
    updateStatusUI();
  }

  // Event Listeners
  micToggleBtn.addEventListener('click', () => {
    if (isLive) {
      stopLiveMic();
    } else {
      startLiveMic();
    }
  });

  chimePinponBtn.addEventListener('click', () => playChime('pinpon'));
  chimeSchoolBtn.addEventListener('click', () => playChime('school'));

  echoButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      applyEchoPreset(btn.dataset.echo);
    });
  });

  recordBtn.addEventListener('click', () => {
    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  });

  playBtn.addEventListener('click', () => {
    if (isPlaying) {
      stopPlayback();
    } else {
      startPlayback();
    }
  });

  alertClose.addEventListener('click', hideAlert);

  parentHelpBtn.addEventListener('click', () => {
    helpModal.hidden = false;
  });

  closeHelpBtn.addEventListener('click', () => {
    helpModal.hidden = true;
  });

  helpModal.addEventListener('click', (event) => {
    if (event.target === helpModal) {
      helpModal.hidden = true;
    }
  });

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    installBox.hidden = false;
  });

  installAppBtn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    try {
      await deferredInstallPrompt.userChoice;
    } catch (_) {}
    deferredInstallPrompt = null;
    installBox.hidden = true;
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    installBox.hidden = true;
  });

  // Clean up mic if tab/app is backgrounded
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (isLive) stopLiveMic();
      if (isRecording) stopRecording();
      if (isPlaying) stopPlayback();
    }
  });

  // Register Service Worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
