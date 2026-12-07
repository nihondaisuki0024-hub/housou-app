(() => {
  'use strict';

  const ECHO_PRESETS = {
    none: { wet: 0.0, feedback: 0.0, delay: 0.15 },
    low: { wet: 0.3, feedback: 0.22, delay: 0.18 },
    mid: { wet: 0.5, feedback: 0.38, delay: 0.25 },
    high: { wet: 0.72, feedback: 0.5, delay: 0.33 }
  };

  const VOICE_LABELS = {
    normal: 'ふつう',
    high: 'たかいこえ',
    monster: 'かいじゅう',
    robot: 'ロボット'
  };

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
  const voiceButtons = Array.from(document.querySelectorAll('.btn-voice'));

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

  // Voice Changer Graph Nodes
  let voiceInputNode = null;
  let voiceOutputNode = null;
  let voiceBranchGains = null;

  let currentEchoKey = 'low';
  let currentVoiceKey = 'normal';

  // Live Mic State
  let isLive = false;
  let liveStream = null;
  let liveSourceNode = null;
  let micGainNode = null;
  let analyserNode = null;
  let meterRafId = null;

  // Chime State
  let chimeVisualTimers = [];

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

  /**
   * Build a pure Web Audio dual-delay granular pitch shifter.
   * direction: 'up' (high voice) ramps delay 1 -> 0; 'down' (monster) ramps delay 0 -> 1.
   */
  function createPitchShifterBranch(ctx, inputNode, bufferTime, delayExcursion, direction) {
    const sampleRate = ctx.sampleRate;
    const frameCount = Math.max(256, Math.round(bufferTime * sampleRate));

    const rampBuffer = ctx.createBuffer(1, frameCount, sampleRate);
    const windowBuffer = ctx.createBuffer(1, frameCount, sampleRate);
    const rampData = rampBuffer.getChannelData(0);
    const windowData = windowBuffer.getChannelData(0);

    for (let i = 0; i < frameCount; i += 1) {
      const p = i / frameCount;
      rampData[i] = direction === 'up' ? 1 - p : p;
      const s = Math.sin(Math.PI * p);
      windowData[i] = s * s;
    }

    const branchOut = ctx.createGain();
    branchOut.gain.value = 1.0;

    const t0 = ctx.currentTime + 0.02;

    const createChannel = (offsetSec) => {
      const delay = ctx.createDelay(0.5);
      delay.delayTime.value = 0.002;

      const fadeGain = ctx.createGain();
      fadeGain.gain.value = 0;

      const rampSrc = ctx.createBufferSource();
      rampSrc.buffer = rampBuffer;
      rampSrc.loop = true;

      const rampScale = ctx.createGain();
      rampScale.gain.value = delayExcursion;

      const winSrc = ctx.createBufferSource();
      winSrc.buffer = windowBuffer;
      winSrc.loop = true;

      inputNode.connect(delay);
      delay.connect(fadeGain);
      fadeGain.connect(branchOut);

      rampSrc.connect(rampScale);
      rampScale.connect(delay.delayTime);
      winSrc.connect(fadeGain.gain);

      rampSrc.start(t0, offsetSec);
      winSrc.start(t0, offsetSec);
    };

    createChannel(0);
    createChannel(bufferTime / 2);

    return branchOut;
  }

  function buildVoiceChangerGraph() {
    voiceInputNode = audioCtx.createGain();
    voiceInputNode.gain.value = 1.0;

    voiceOutputNode = audioCtx.createGain();
    voiceOutputNode.gain.value = 1.0;

    // 1. Normal branch
    const normalOut = audioCtx.createGain();
    voiceInputNode.connect(normalOut);
    normalOut.connect(voiceOutputNode);

    // 2. High voice branch (~1.45x pitch up)
    const highShifter = createPitchShifterBranch(audioCtx, voiceInputNode, 0.08, 0.036, 'up');
    const highShelf = audioCtx.createBiquadFilter();
    highShelf.type = 'highshelf';
    highShelf.frequency.value = 1800;
    highShelf.gain.value = 3;
    const highOut = audioCtx.createGain();
    highShifter.connect(highShelf);
    highShelf.connect(highOut);
    highOut.connect(voiceOutputNode);

    // 3. Monster branch (~0.72x pitch down)
    const monsterShifter = createPitchShifterBranch(audioCtx, voiceInputNode, 0.09, 0.0252, 'down');
    const lowShelf = audioCtx.createBiquadFilter();
    lowShelf.type = 'lowshelf';
    lowShelf.frequency.value = 240;
    lowShelf.gain.value = 5;
    const monsterOut = audioCtx.createGain();
    monsterShifter.connect(lowShelf);
    lowShelf.connect(monsterOut);
    monsterOut.connect(voiceOutputNode);

    // 4. Robot branch (55Hz ring modulator + subtle dry bleed + short metallic comb delay)
    const ringGain = audioCtx.createGain();
    ringGain.gain.value = 0;

    const ringOsc = audioCtx.createOscillator();
    ringOsc.type = 'sine';
    ringOsc.frequency.value = 55;

    const modDepth = audioCtx.createGain();
    modDepth.gain.value = 0.85;

    ringOsc.connect(modDepth);
    modDepth.connect(ringGain.gain);
    ringOsc.start();

    const robotDryBleed = audioCtx.createGain();
    robotDryBleed.gain.value = 0.2;

    const robotMix = audioCtx.createGain();
    robotMix.gain.value = 1.0;

    voiceInputNode.connect(ringGain);
    ringGain.connect(robotMix);
    voiceInputNode.connect(robotDryBleed);
    robotDryBleed.connect(robotMix);

    const combDelay = audioCtx.createDelay(0.1);
    combDelay.delayTime.value = 0.012;
    const combFeedback = audioCtx.createGain();
    combFeedback.gain.value = 0.42;

    const robotOut = audioCtx.createGain();
    robotMix.connect(combDelay);
    combDelay.connect(combFeedback);
    combFeedback.connect(combDelay);
    robotMix.connect(robotOut);
    combDelay.connect(robotOut);
    robotOut.connect(voiceOutputNode);

    voiceBranchGains = {
      normal: normalOut,
      high: highOut,
      monster: monsterOut,
      robot: robotOut
    };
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

      buildVoiceChangerGraph();
      applyEchoPreset(currentEchoKey, true);
      applyVoicePreset(currentVoiceKey, true);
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

  function applyVoicePreset(voiceKey, immediate = false) {
    const resolvedKey = VOICE_LABELS[voiceKey] ? voiceKey : 'normal';
    currentVoiceKey = resolvedKey;

    voiceButtons.forEach((btn) => {
      const active = btn.dataset.voice === resolvedKey;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    updateStatusUI();

    if (!audioCtx || !voiceBranchGains) return;

    const now = audioCtx.currentTime;
    Object.entries(voiceBranchGains).forEach(([key, gainNode]) => {
      const target = key === resolvedKey ? 1.0 : 0.0;
      if (immediate) {
        gainNode.gain.setValueAtTime(target, now);
      } else {
        gainNode.gain.setTargetAtTime(target, now, 0.02);
      }
    });
  }

  function updateStatusUI() {
    statusCard.classList.toggle('is-live', isLive);

    if (isLive) {
      const voiceSuffix = currentVoiceKey === 'normal' ? '' : `（${VOICE_LABELS[currentVoiceKey]}）`;
      statusText.textContent = `ほうそうちゅう！${voiceSuffix}`;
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

  async function requestMicStream() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('NO_MEDIA_DEVICES');
    }

    const preferredDeviceId = await findPreferredPhoneMicId();
    const audioConfig = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false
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

    try {
      await ensureAudioGraph();
      const stream = await requestMicStream();

      liveStream = stream;
      liveSourceNode = audioCtx.createMediaStreamSource(stream);
      micGainNode = audioCtx.createGain();
      micGainNode.gain.value = 1.0;

      analyserNode = audioCtx.createAnalyser();
      analyserNode.fftSize = 256;

      // liveSourceNode -> micGainNode -> voiceInputNode -> [4 branches] -> voiceOutputNode -> analyserNode -> masterGain & echoSendGain
      liveSourceNode.connect(micGainNode);
      micGainNode.connect(voiceInputNode);
      voiceOutputNode.connect(analyserNode);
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
    if (voiceOutputNode) {
      try {
        voiceOutputNode.disconnect();
      } catch (_) {}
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

  voiceButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      applyVoicePreset(btn.dataset.voice);
    });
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
    if (document.hidden && isLive) {
      stopLiveMic();
    }
  });

  // Register Service Worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
