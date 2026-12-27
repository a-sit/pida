/**
 * Demo zu `pida.js` („Einfach signieren“): eine Seite, wie sie eine Fachanwendung hätte – Dokumente wählen oder
 * hineinziehen, mit PIDA signieren, signiert zurückbekommen. Liegt neben PIDA Web unter /einfach-signieren/ und
 * lässt sich zum Test auch von einer anderen Herkunft ausliefern (`?pida=https://…/` zeigt dann auf PIDA Web).
 * Eigene Datei: Die Inhaltsrichtlinie von PIDA Web erlaubt keine Skripte in der Seite.
 */
  // Adresse von PIDA Web: eine Ebene über dieser Seite; ?pida=… für eine Demo auf fremder Herkunft
  const pida = new URL(new URLSearchParams(location.search).get('pida') ?? '../', location.href);
  const src = new URL('pida.js', pida).href;
  const foreign = pida.origin !== location.origin;
  document.getElementById('src').textContent = src;

  const $ = (id) => document.getElementById(id);
  const card = $('card'), drop = $('drop'), input = $('files'), list = $('list'), signBtn = $('sign'), state = $('state');
  const TEXT = {
    de: {
      pageTitle: 'Einfach signieren – PIDA Web in eigene Anwendungen einbinden', eyebrow: 'Einfach signieren · Demo', title: 'Dokumente mit PIDA signieren',
      intro: 'So sieht es aus, wenn eine Webanwendung PIDA einbindet: Sie lädt nur <code>pida.js</code> und übergibt die Dokumente.',
      introForeign: 'Diese Seite läuft auf einer anderen Herkunft als PIDA Web und bindet nur <code>pida.js</code> ein.',
      drop: 'PDFs hierher ziehen', dropHint: 'oder <span class="link">Dateien auswählen</span><span class="hint"> – auch mehrere auf einmal</span>',
      list: 'Dokumente', langLabel: 'Sprache', samples: 'Beispiel-PDFs laden', clear: 'Liste leeren',
      privacy: 'Die Dokumente gehen im Browser direkt an das PIDA-Fenster und kommen signiert von dort zurück. Zum Signieren mit ID Austria überträgt PIDA sie über seinen Server an A-Trust; gespeichert werden sie dort nicht.',
      howto: 'So bindet eine Anwendung PIDA ein', codeProgress: 'Fortschritt je Dokument', codeResult: 'documents[i].file ist das signierte PDF',
      status: { ready: 'Bereit', pending: 'Bei PIDA', signed: 'Signiert', failed: 'Fehlgeschlagen', cancelled: 'Abgebrochen' },
      sign: (n) => (n > 1 ? `${n} Dokumente mit PIDA signieren` : n === 1 ? '1 Dokument mit PIDA signieren' : 'Mit PIDA signieren'),
      save: (name) => `${name} speichern`, saveTitle: 'Signiertes PDF speichern', remove: (name) => `${name} entfernen`, removeTitle: 'Entfernen',
      skipped: (n) => (n === 1 ? '1 Datei ist kein PDF und wurde ausgelassen.' : `${n} Dateien sind keine PDFs und wurden ausgelassen.`),
      open: 'PIDA ist in einem eigenen Fenster geöffnet …', done: (n, of) => `${n} von ${of} signiert.`,
      closed: (n, of) => `PIDA wurde geschlossen – ${n} von ${of} signiert.`,
      blocked: 'Der Browser hat das PIDA-Fenster blockiert. Bitte Popups für diese Seite erlauben.', error: (m) => `Fehler: ${m}`,
      unreachable: (src) => `pida.js ist unter ${src} nicht erreichbar.`, decimal: ',',
    },
    en: {
      pageTitle: 'Simply sign – integrating PIDA Web into your own application', eyebrow: 'Simply sign · Demo', title: 'Sign documents with PIDA',
      intro: 'This is what it looks like when a web application integrates PIDA: it only loads <code>pida.js</code> and hands over the documents.',
      introForeign: 'This page runs on a different origin than PIDA Web and only includes <code>pida.js</code>.',
      drop: 'Drag PDFs here', dropHint: 'or <span class="link">choose files</span><span class="hint"> – several at once if you like</span>',
      list: 'Documents', langLabel: 'Language', samples: 'Load sample PDFs', clear: 'Clear list',
      privacy: 'The documents go straight to the PIDA window within your browser and come back signed. To sign with ID Austria, PIDA transfers them to A-Trust via its server, which does not store them.',
      howto: 'How an application integrates PIDA', codeProgress: 'progress per document', codeResult: 'documents[i].file is the signed PDF',
      status: { ready: 'Ready', pending: 'With PIDA', signed: 'Signed', failed: 'Failed', cancelled: 'Cancelled' },
      sign: (n) => (n > 1 ? `Sign ${n} documents with PIDA` : n === 1 ? 'Sign 1 document with PIDA' : 'Sign with PIDA'),
      save: (name) => `Save ${name}`, saveTitle: 'Save signed PDF', remove: (name) => `Remove ${name}`, removeTitle: 'Remove',
      skipped: (n) => (n === 1 ? '1 file is not a PDF and was left out.' : `${n} files are not PDFs and were left out.`),
      open: 'PIDA is open in its own window …', done: (n, of) => `${n} of ${of} signed.`,
      closed: (n, of) => `PIDA was closed – ${n} of ${of} signed.`,
      blocked: 'The browser blocked the PIDA window. Please allow pop-ups for this page.', error: (m) => `Error: ${m}`,
      unreachable: (src) => `pida.js cannot be reached at ${src}.`, decimal: '.',
    },
  };
  // Sprache: ?lang=de|en, sonst die des Browsers; der Schalter merkt sich nichts (Demo)
  const asked = new URLSearchParams(location.search).get('lang');
  let lang = asked === 'de' || asked === 'en' ? asked : navigator.language.toLowerCase().startsWith('de') ? 'de' : 'en';
  let T = TEXT[lang];
  /** letzte Statusmeldung als Funktion, damit sie beim Sprachwechsel mitgeht */
  let message = null;
  /** @type {{ file: File, status: string, result: File | null, url: string | null }[]} */
  let docs = [];
  let busy = false;

  const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1).replace('.', T.decimal)} MB`);
  const say = (text, error = false) => { message = text ? { text, error } : null; state.textContent = typeof text === 'function' ? text() : text; state.classList.toggle('error', error); };
  const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
  const svg = (d) => { const t = document.createElement('template'); t.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`; return t.content.firstChild; };

  function render() {
    card.classList.toggle('has-files', docs.length > 0);
    list.replaceChildren(...docs.map((d, i) => {
      const shown = d.result ?? d.file;
      const li = el('li', {}, el('div', { className: 'ico', textContent: 'PDF' }),
        el('div', {}, el('div', { className: 'name', textContent: shown.name, title: shown.name }), el('div', { className: 'meta', textContent: size(shown.size) })),
        el('span', { className: 'pill', textContent: T.status[d.status] }));
      li.dataset.status = d.status;
      if (d.url) {
        const a = el('a', { className: 'icon-btn dl', href: d.url, download: d.result.name, title: T.saveTitle }, svg('<path d="M12 4v11m0 0-4-4m4 4 4-4"/><path d="M5 19h14"/>'));
        a.setAttribute('aria-label', T.save(d.result.name));
        li.append(a);
      } else if (!busy) {
        const b = el('button', { className: 'icon-btn', title: T.removeTitle, onclick: () => { docs.splice(i, 1); render(); } }, svg('<path d="M6 6l12 12M18 6 6 18"/>'));
        b.setAttribute('aria-label', T.remove(d.file.name));
        li.append(b);
      } else {
        li.append(el('span'));
      }
      return li;
    }));
    const open = docs.filter((d) => d.status !== 'signed').length;
    signBtn.disabled = busy || open === 0;
    signBtn.textContent = T.sign(open);
    $('clear').hidden = busy || docs.length === 0;
    $('samples').hidden = busy;
  }

  function add(files) {
    const pdfs = [...files].filter((f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
    const skipped = files.length - pdfs.length;
    docs.push(...pdfs.map((file) => ({ file, status: 'ready', result: null, url: null })));
    say(skipped > 0 ? () => T.skipped(skipped) : '', skipped > 0);
    render();
  }

  // Auswahl und Ablegen (die ganze Seite nimmt Dateien an)
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } };
  input.onchange = () => { add(input.files); input.value = ''; };
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
  addEventListener('dragenter', (e) => { if (hasFiles(e) && !busy) { depth += 1; document.body.classList.add('dragging'); } });
  addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (depth === 0) document.body.classList.remove('dragging'); });
  addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    document.body.classList.remove('dragging');
    if (!busy) add(e.dataTransfer.files);
  });

  $('clear').onclick = () => { docs.forEach((d) => d.url && URL.revokeObjectURL(d.url)); docs = []; say(''); render(); };
  $('samples').onclick = async () => {
    const bytes = await (await fetch('Beispiel.pdf')).arrayBuffer();
    add([new File([bytes], 'Vertrag.pdf', { type: 'application/pdf' }), new File([bytes], 'Anhang.pdf', { type: 'application/pdf' })]);
  };

  let sign = null;
  import(src).then((m) => { sign = m.sign; }, () => say(() => T.unreachable(src), true));

  signBtn.onclick = async () => {
    if (!sign) return;
    const batch = docs.filter((d) => d.status !== 'signed');
    busy = true;
    batch.forEach((d) => { d.status = 'pending'; });
    say(() => T.open);
    render();
    const apply = (doc, i) => {
      const d = batch[i];
      d.status = doc.status === 'pending' ? 'cancelled' : doc.status;
      if (doc.file && !d.url) { d.result = doc.file; d.url = URL.createObjectURL(doc.file); }
      render();
    };
    try {
      // direkt im Klick aufrufen: sonst blockiert der Browser das Fenster
      const { documents, completed } = await sign(batch.map((d) => d.file), { locale: lang, onDocument: apply });
      busy = false;
      documents.forEach(apply);
      const n = batch.filter((d) => d.status === 'signed').length;
      const of = batch.length;
      say(completed ? () => T.done(n, of) : () => T.closed(n, of));
    } catch (e) {
      busy = false;
      batch.forEach((d) => { if (d.status === 'pending') d.status = 'ready'; });
      const text = e.message;
      say(text.includes('blockiert') ? () => T.blocked : () => T.error(text), true);
    }
    render();
  };

  function setLang(next) {
    lang = next;
    T = TEXT[lang];
    document.documentElement.lang = lang;
    document.title = T.pageTitle;
    document.querySelectorAll('[data-i18n]').forEach((e) => { e.textContent = T[e.dataset.i18n]; });
    document.querySelectorAll('[data-i18n-html]').forEach((e) => { e.innerHTML = T[e.dataset.i18nHtml === 'intro' && foreign ? 'introForeign' : e.dataset.i18nHtml]; });
    list.setAttribute('aria-label', T.list);
    $('lang').setAttribute('aria-label', T.langLabel);
    $('lang').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === lang)));
    $('code-lang').textContent = lang;
    if (message) say(message.text, message.error);
    render();
  }
  $('lang').querySelectorAll('button').forEach((b) => { b.onclick = () => setLang(b.dataset.lang); });
  setLang(lang);
