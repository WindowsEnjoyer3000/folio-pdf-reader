const wordRates = [120, 160, 200, 240, 280, 320, 400];
const voiceRates = [0.75, 1, 1.25, 1.5, 1.75, 2];

function preferredVoice(synth) {
  const local = synth?.getVoices().filter(v => v.localService === true && /^en(?:[-_]|$)/i.test(v.lang)) || [];
  const deviceLanguage = navigator.language.toLowerCase();
  return local.find(v => v.lang.toLowerCase() === deviceLanguage)
    || local.find(v => v.default) || local[0];
}

function initialRate(mode) {
  const choices = mode === 'word' ? wordRates : voiceRates;
  try {
    const saved = Number(localStorage.getItem('folio.rate.' + mode));
    if (choices.includes(saved)) return saved;
  } catch { /* Device storage may be unavailable. */ }
  return mode === 'word' ? 200 : 1;
}

export function createAids({ getPassage }) {
  const dialog = document.createElement('dialog');
  dialog.id = 'passage-aid';
  dialog.setAttribute('aria-labelledby', 'aid-title');
  dialog.innerHTML = `
    <div class="aid-header">
      <h2 id="aid-title"></h2>
      <button id="aid-close" type="button">Close</button>
    </div>
    <div id="aid-stage">
      <div id="aid-word" aria-live="off"></div>
      <p id="aid-speech-text" hidden></p>
    </div>
    <div class="aid-meta"><span id="aid-position"></span>
      <label id="aid-rate-label">Speed <select id="aid-rate"></select></label>
    </div>
    <div class="aid-buttons">
      <button id="aid-restart" type="button">Restart</button>
      <button id="aid-prev" type="button">Back</button>
      <button id="aid-toggle" type="button">Pause</button>
      <button id="aid-next" type="button">Next</button>
    </div>
    <p id="aid-status" role="status"></p>`;
  document.body.append(dialog);

  const get = id => dialog.querySelector('#aid-' + id);
  const toggle = get('toggle');
  const rateField = get('rate');
  const synth = window.speechSynthesis;
  let mode = '';
  let paragraph = null;
  let words = [];
  let index = 0;
  let playing = false;
  let finished = false;
  let timer = 0;
  let utterance = null;

  function stopPlayback() {
    clearTimeout(timer);
    playing = false;
    if (utterance) {
      // Detach callbacks before cancellation; some engines report a late end.
      utterance.onend = utterance.onerror = utterance.onboundary = null;
      utterance = null;
      synth.cancel();
    }
  }

  function display() {
    const wordMode = mode === 'word';
    get('word').textContent = wordMode ? words[index] ?? '' : '';
    get('position').textContent = wordMode && words.length ? (index + 1) + ' / ' + words.length : '';
    get('prev').disabled = index === 0;
    get('next').disabled = index >= words.length - 1;
    toggle.textContent = playing ? 'Pause' : finished ? 'Replay' : 'Play';
  }

  function end() {
    stopPlayback();
    finished = true;
    get('status').textContent = 'End of paragraph.';
    display();
  }

  function scheduleWord() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!playing) return;
      if (index + 1 >= words.length) return end();
      index++;
      display();
      scheduleWord();
    }, 60000 / Number(rateField.value));
  }

  function speakChunk(voice) {
    // Limit utterance length. Some local engines truncate long paragraphs.
    const start = index;
    let after = start;
    let length = 0;
    const offsets = [];
    while (after < words.length && length < 145) {
      offsets.push(length);
      length += words[after].length + 1;
      after++;
      if (/[.!?][”’"')\]]*$/.test(words[after - 1])) break;
    }
    const current = new SpeechSynthesisUtterance(words.slice(start, after).join(' '));
    current.voice = voice;
    current.lang = voice.lang;
    current.rate = Number(rateField.value);
    utterance = current;
    current.onboundary = event => {
      if (utterance !== current) return;
      let word = 0;
      while (word + 1 < offsets.length && offsets[word + 1] <= event.charIndex) word++;
      index = start + word;
    };
    current.onend = () => {
      if (utterance !== current || !playing) return;
      utterance = null;
      if (after >= words.length) return end();
      index = after;
      speakChunk(voice);
    };
    current.onerror = () => {
      if (utterance !== current) return;
      stopPlayback();
      get('status').textContent = 'This voice could not read the passage. Check the installed English voice, then try Play.';
      display();
    };
    try { synth.speak(current); }
    catch { current.onerror(); }
  }

  function updateVoice() {
    if (mode !== 'speech' || !dialog.open || playing || !words.length) return;
    const voice = window.SpeechSynthesisUtterance && preferredVoice(synth);
    toggle.disabled = get('restart').disabled = !voice;
    get('status').textContent = voice ? voice.name : 'No offline English voice is available in this browser. Check the speech voices installed on this device.';
  }

  function play() {
    stopPlayback();
    if (!words.length) return;
    if (finished) index = 0;
    finished = false;
    if (mode === 'speech') {
      updateVoice();
      const voice = window.SpeechSynthesisUtterance && preferredVoice(synth);
      if (!voice) return display();
      playing = true;
      speakChunk(voice);
    } else {
      playing = true;
      get('status').textContent = '';
      scheduleWord();
    }
    display();
  }

  function pause() {
    stopPlayback();
    display();
  }

  function step(direction) {
    stopPlayback();
    finished = false;
    index = Math.max(0, Math.min(words.length - 1, index + direction));
    get('status').textContent = '';
    display();
  }

  function close(restorePassage = true) {
    stopPlayback();
    if (!dialog.open) return;
    dialog.close();
    if (restorePassage && paragraph?.isConnected && paragraph.getClientRects().length) {
      if (!paragraph.hasAttribute('tabindex')) paragraph.tabIndex = -1;
      paragraph.focus({ preventScroll: true });
      paragraph.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
    paragraph = null;
    words = [];
    get('speech-text').textContent = get('word').textContent = '';
  }

  function open(nextMode) {
    close(false);
    mode = nextMode;
    paragraph = getPassage();
    const text = paragraph?.textContent.trim() || '';
    words = text.match(/\S+/gu) || [];
    index = 0;
    finished = false;
    const wordMode = mode === 'word';
    get('title').textContent = wordMode ? 'Play paragraph' : 'Read aloud';
    get('word').hidden = !wordMode;
    get('speech-text').hidden = wordMode;
    get('speech-text').textContent = wordMode ? '' : text;
    get('prev').hidden = get('next').hidden = !wordMode;
    const rates = wordMode ? wordRates : voiceRates;
    rateField.replaceChildren(...rates.map(rate => new Option(wordMode ? rate + ' words/min' : rate + '×', String(rate))));
    rateField.value = String(initialRate(mode));
    toggle.disabled = get('restart').disabled = !words.length;
    get('status').textContent = words.length ? '' : 'Open a text view and select a paragraph to use this tool.';
    display();
    dialog.showModal();
    if (words.length) play();
    (toggle.disabled ? get('close') : toggle).focus();
  }

  function setRate() {
    try { localStorage.setItem('folio.rate.' + mode, rateField.value); }
    catch { /* Continue without saving. */ }
    if (playing) play();
  }

  get('close').addEventListener('click', () => close());
  toggle.addEventListener('click', () => playing ? pause() : play());
  get('prev').addEventListener('click', () => step(-1));
  get('next').addEventListener('click', () => step(1));
  get('restart').addEventListener('click', () => {
    index = 0;
    finished = false;
    play();
  });
  rateField.addEventListener('change', setRate);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('keydown', event => {
    if (event.target === rateField || mode !== 'word') return;
    const direction = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (direction) {
      event.preventDefault();
      event.stopPropagation();
      step(direction);
    }
  });
  document.getElementById('read-aloud').addEventListener('click', () => open('speech'));
  document.getElementById('word-reader').addEventListener('click', () => open('word'));
  document.addEventListener('visibilitychange', () => { if (document.hidden && playing) pause(); });
  window.addEventListener('pagehide', () => close(false));
  synth?.addEventListener('voiceschanged', updateVoice);
  return { reset: () => close(false) };
}
