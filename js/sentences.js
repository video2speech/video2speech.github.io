// Loads and validates the reading material (same files and checks as the legacy recorder).
window.V2S = window.V2S || {};

V2S.sentences = (() => {
  const cfg = V2S.config;
  const cache = {};

  async function loadFile(path) {
    const separator = path.includes('?') ? '&' : '?';
    const response = await fetch(`${path}${separator}v=${cfg.MATERIAL_VERSION}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    const lines = (await response.text()).replace(/\r/g, '').split('\n');
    if (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    const blank = lines.findIndex(line => line.trim() === '');
    if (blank !== -1) throw new Error(`${path}: blank line at ${blank + 1}`);
    return lines.map(line => line.trim());
  }

  function findDuplicates(list) {
    const seen = new Set();
    const duplicates = new Set();
    list.forEach(sentence => {
      const key = sentence.toLowerCase();
      if (seen.has(key)) duplicates.add(sentence);
      else seen.add(key);
    });
    return [...duplicates];
  }

  // `shortRepeats`: sentences of 1-3 words may appear this many times (v3).
  function validate(label, list, expected, shortRepeats = 1) {
    if (list.length !== expected) throw new Error(`${label} must contain ${expected} sentences, but has ${list.length}.`);
    const counts = new Map();
    list.forEach(s => counts.set(s.toLowerCase(), (counts.get(s.toLowerCase()) || 0) + 1));
    const words = s => s.split(/\s+/).filter(Boolean).length;
    const duplicates = shortRepeats > 1
      ? list.filter(s => counts.get(s.toLowerCase()) > (words(s) <= 3 ? shortRepeats : 1))
      : findDuplicates(list);
    if (duplicates.length) throw new Error(`${label} has duplicate sentences: ${duplicates.slice(0, 3).join(' | ')}`);
  }

  // ---- each participant's reading history (owner, 2026-12-06; config HISTORY_FILE) ----
  // Fetched once per page; the last copy fetched is kept on the device, for a page opened
  // without the network. { updated, participants: { ID: { basic, rainbow, open } } }.
  const HISTORY_COPY = 'v2s.participantHistory';
  let history = null;
  async function loadHistory() {
    if (history) return history;
    const usable = h => h && typeof h === 'object' && h.participants && typeof h.participants === 'object';
    try {
      const response = await fetch(`${cfg.HISTORY_FILE}?v=${Date.now()}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const fetched = await response.json();
      if (!usable(fetched)) throw new Error('not a history file');
      history = fetched;
      try { localStorage.setItem(HISTORY_COPY, JSON.stringify(fetched)); } catch (_) { /* full: the page still has it */ }
    } catch (error) {
      let copy = null;
      try { copy = JSON.parse(localStorage.getItem(HISTORY_COPY) || 'null'); } catch (_) { copy = null; }
      history = usable(copy) ? copy : { updated: null, participants: {} };
      console.warn('[v2s] participant history not fetched; using', usable(copy) ? 'the copy on this device' : 'none', error);
    }
    return history;
  }
  const lineList = list => Array.isArray(list) ? [...new Set(list.map(Number).filter(n => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b) : [];
  // A participant's history ({ basic, rainbow, open, updated }; lists sorted), or null.
  async function historyOf(participantId) {
    const h = await loadHistory();
    const entry = participantId ? h.participants[String(participantId)] : null;
    if (!entry || typeof entry !== 'object') return null;
    return { basic: lineList(entry.basic), rainbow: entry.rainbow === true, open: lineList(entry.open), updated: h.updated || null };
  }

  // Returns { setKey, warmupCount, formalCount, all } where all = warm-up + formal. A set
  // with a reading order (Open) is in that order, the same for everyone (owner, 2026-12-05),
  // less the lines this participant has already recorded (their history, or the set's
  // `alreadyRead` file), and also gives `lines` (each formal sentence's line in the file,
  // 1-based), `positions` (its place in the shared order, 1-based: the same sentence has
  // the same number for everyone), `readLines` (the lines left out) and `fitList` (a sample
  // to size the text by).
  async function load(setKey, participantId = null) {
    const set = cfg.SETS[setKey];
    if (!set) throw new Error(`Unknown sentence set: ${setKey}`);
    return loadSet(setKey, set, participantId);
  }

  // `readLines`: the lines to leave out, if given (the ones a progress record was made with).
  async function loadSet(setKey, set, participantId, readLines = null) {
    let read = readLines ? lineList(readLines) : null;
    if (!read && set.history && participantId) {
      const h = await historyOf(participantId);
      read = h ? (set.order ? h.open : h.basic) : [];
    }
    const readFile = !read && set.alreadyRead && participantId ? set.alreadyRead[String(participantId)] || null : null;
    if (readFile) read = lineList(await loadFile(readFile));
    read = (read || []).filter(n => n <= set.count);
    // A set read to its end is not emptied: it is complete (main.js applyHistory).
    if (read.length >= set.count) read = [];
    const cacheKey = `${setKey}#${read.join(',')}`;
    if (cache[cacheKey]) return cache[cacheKey];
    const [warmup, formal] = await Promise.all([loadFile(cfg.WARMUP_FILE), loadFile(set.file)]);
    validate('Warm-up file', warmup, cfg.WARMUP_COUNT);
    validate('Sentence file', formal, set.count, set.shortRepeats || 1);
    const combined = findDuplicates([...warmup, ...new Set(formal)]);
    if (combined.length) throw new Error(`Warm-up and sentence files overlap: ${combined.slice(0, 3).join(' | ')}`);
    let order = formal.map((_, i) => i);
    if (set.order) {
      const size = cfg.BLOCK_SIZE;
      const parts = set.order.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, k) => from + k));
      order = parts.flatMap(p => Array.from({ length: size }, (_, j) => (p - 1) * size + j));
      if (order.length !== formal.length || new Set(order).size !== formal.length) {
        throw new Error(`The reading order of ${set.label} does not cover each sentence once.`);
      }
    }
    const placeOf = new Map(order.map((line, k) => [line, k + 1]));
    // Sentences this participant already recorded: left out (lines 1-based).
    if (read.length) {
      const done = new Set(read);
      order = order.filter(i => !done.has(i + 1));
    }
    const ordered = order.map(i => formal[i]);
    const material = { setKey, warmupCount: warmup.length, formalCount: ordered.length, all: [...warmup, ...ordered] };
    material.readLines = read;
    material.placeOfLine = line => placeOf.get(line - 1);   // a line's place in the order (Basic: its number)
    if (set.order || read.length) {
      material.lines = order.map(i => i + 1);
      material.positions = order.map(i => placeOf.get(i));
      material.fileCount = formal.length;   // file names keep "<line>-<sentences in the file>"
      // The text is sized for the whole set (the same size whatever is left out).
      material.fitList = [...warmup, ...(set.order ? ordered : formal).slice(0, 1000)];
      material.fitList.sample = formal.length > 1000;   // a sample: the card keeps a line more (ui.js)
    }
    cache[cacheKey] = material;
    return material;
  }

  // A set that replaced an older version with the same lines and reading order (`carryFrom`;
  // owner, 2026-12-06: open-vocab-v3.4 -> v4, 174 repeated short lines replaced in place):
  // the participant's progress in the old version, carried over — the same place in the
  // shared order (the first sentence of theirs at or after it), the same day and round;
  // the bookkeeping of each sentence (takeCounts, usable) goes with it when its words are
  // unchanged. Null when there is nothing to carry.
  async function carry(setKey, material, old, participantId) {
    const spec = (cfg.SETS[setKey] || {}).carryFrom;
    if (!spec || !old || !material.positions) return null;
    const before = await loadSet(spec.key, spec, participantId);
    return {
      ...old,
      ...move(before, material, old),
      sentenceSet: `${participantId}::${setKey}`,
      set: setKey,
      readLines: material.readLines,
      carriedFrom: { set: spec.key, currentIndex: old.currentIndex, at: new Date().toISOString() },
      timestamp: new Date().toISOString()
    };
  }

  // A progress record made when other lines were left out (the participant's history has
  // changed since): the same place in the shared order (the first sentence still to read at
  // or after it) and each sentence's bookkeeping, in this material. Null if nothing changed.
  async function remap(setKey, material, record, participantId) {
    if (!record || !cfg.SETS[setKey] || !Array.isArray(material.readLines)) return null;
    // A record made before this was kept: made with nothing left out (a new one is at its start).
    const made = Array.isArray(record.readLines) ? lineList(record.readLines) : [];
    if (made.join(',') === material.readLines.join(',')) {
      if (Array.isArray(record.readLines)) return null;
      record.readLines = material.readLines;
      return record;
    }
    const before = await loadSet(setKey, cfg.SETS[setKey], participantId, made);
    return Object.assign(record, move(before, material, record), { readLines: material.readLines, timestamp: new Date().toISOString() });
  }

  // The shared position of the last sentence before a record's place (0: none, or practice).
  function lastPosition(material, record) {
    const formal = Math.max(0, Number(record.currentIndex) || 0) - material.warmupCount;
    if (record.completed) return material.formalCount ? placeAt(material, material.formalCount - 1) : 0;
    if (formal <= 0) return 0;
    return placeAt(material, Math.min(formal, material.formalCount) - 1);
  }
  // The place in the order of formal sentence k (0-based), and its line in the file.
  const placeAt = (material, k) => material.positions ? material.positions[k] : k + 1;
  const lineAt = (material, k) => material.lines ? material.lines[k] : k + 1;

  // From one material (`before`) to another with the same file and order: { currentIndex,
  // takeCounts, usable }.
  function move(before, material, old) {
    const w = before.warmupCount;
    const last = material.all.length - 1;
    const indexOfLine = new Map(Array.from({ length: material.formalCount }, (_, k) => [lineAt(material, k), material.warmupCount + k]));
    const map = i => {
      if (i < w) return i;
      if (i - w >= before.formalCount) return last;
      const p = placeAt(before, i - w);
      const k = Array.from({ length: material.formalCount }, (_, q) => placeAt(material, q)).findIndex(q => q >= p);
      return k < 0 ? last : material.warmupCount + k;
    };
    const same = i => {
      if (i < w) return i;
      const j = indexOfLine.get(lineAt(before, i - w));
      return j !== undefined && material.all[j] === before.all[i] ? j : null;
    };
    const rekey = table => {
      const out = {};
      Object.entries(table || {}).forEach(([i, v]) => {
        const j = same(Number(i));
        if (j !== null) out[j] = v;
      });
      return out;
    };
    const currentIndex = Math.min(map(Math.max(0, Number(old.currentIndex) || 0)), last);
    return { currentIndex, takeCounts: rekey(old.takeCounts), usable: rekey(old.usable) };
  }

  // A formal sentence's number for the research team: its place in the shared reading order
  // (Open), or in the set (Basic). `index` counts the practice sentences too.
  const sentenceNumber = (material, index) => {
    const formal = index - material.warmupCount;
    if (formal < 0) return null;
    return material.positions ? material.positions[formal] : formal + 1;
  };

  // The Rainbow Passage, one sentence at a time (no practice of its own). Its file marks
  // its phrases: " || " between clauses (after a comma, before "and"), " | " between the
  // smaller phrases. Its lines break only there (ui.js). The sentences themselves (file
  // names, sidecars) are the words alone.
  const phraseMap = new Map();
  async function loadRainbow() {
    const key = cfg.RAINBOW.key;
    if (cache[key]) return cache[key];
    const marked = await loadFile(cfg.RAINBOW.file);
    const list = marked.map(line => {
      const parts = line.split(/\s*(\|\|?)\s*/);
      const phrases = [];
      for (let i = 0; i < parts.length; i += 2) phrases.push({ text: parts[i], major: i > 0 && parts[i - 1] === '||' });
      const sentence = phrases.map(phrase => phrase.text).join(' ');
      phraseMap.set(sentence, phrases);
      return sentence;
    });
    validate('Rainbow Passage file', list, cfg.RAINBOW.count);
    cache[key] = { setKey: key, warmupCount: 0, formalCount: list.length, all: list };
    return cache[key];
  }

  // A sentence's phrases, if its file marks them (the Rainbow Passage): [{ text, major }],
  // `major` when a clause boundary comes before it; otherwise null.
  const phrasesOf = sentence => phraseMap.get(sentence) || null;

  // ---- a set read a few parts a day (v3.3: 5; owner, 2026-10-21, 5 since 2026-10-23) ----
  // Patients see only today's parts: "Part 1 of 5" each day, the sentences going on from
  // where they stopped (also in the middle of a part). After the 5th, more parts are read
  // one at a time on request, shown without a total (Part 6, 7, ...). The progress record
  // keeps `day` = { date (the device's calendar day), startPart (the part in reading order,
  // from 1, that today's "Part 1" is) }.
  const dailyOf = setKey => (cfg.SETS[setKey] || {}).daily || null;
  const hasRainbow = setKey => Boolean(cfg.SETS[setKey]) && cfg.SETS[setKey].rainbow !== false;

  function today() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  // The part (in reading order, from 1) a sentence index is in; practice counts as part 1.
  function readingPart(material, index) {
    return Math.floor(Math.max(0, index - material.warmupCount) / cfg.BLOCK_SIZE) + 1;
  }

  // On a new day (or after moving back before today's start), today's "Part 1" is the part
  // being read now. `force`: start the count here (Settings moved the place). True if
  // the record changed (to be saved).
  function startDay(setKey, material, progress, { force = false } = {}) {
    if (!dailyOf(setKey) || !progress) return false;
    const part = readingPart(material, progress.currentIndex);
    const day = progress.day;
    if (!force && day && day.date === today() && day.startPart <= part) return false;
    progress.day = { date: today(), startPart: part };
    return true;
  }

  // What a part is shown as: { block, blocks } (blocks null after today's parts).
  // `part`: in reading order, from 1.
  function partView(setKey, material, progress, part) {
    const daily = dailyOf(setKey);
    if (!daily) return { block: part, blocks: Math.ceil(material.formalCount / cfg.BLOCK_SIZE) };
    const start = progress && progress.day && progress.day.startPart <= part ? progress.day.startPart : part;
    const block = part - start + 1;
    return { block, blocks: block <= daily.parts ? daily.parts : null };
  }

  return { load, carry, remap, lastPosition, historyOf, loadHistory, loadRainbow, phrasesOf, sentenceNumber, dailyOf, hasRainbow, startDay, partView, readingPart, today };
})();
