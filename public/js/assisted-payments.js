/* Assisted payments: incremental results, preserved drafts, explicit HTTP work. */
(function () {
  'use strict';
  const english = document.documentElement.lang === "en";
  const entry = document.querySelector('[data-assisted-entry]');
  const detail = document.querySelector('[data-assisted-detail]');
  if (!entry && !detail) return;
  const root = entry || detail;
  const message = root.querySelector('[data-assisted-message]');
  function announce(text, error = false) {
    message.textContent = text;
    message.className = 'alert ' + (error ? 'alert-danger' : 'alert-success');
    message.hidden = !text;
  }
  if (entry) {
    const form = entry.querySelector('[data-assisted-upload]');
    const input = form.elements.files;
    const textarea = form.elements.text;
    const fileList = form.querySelector('[data-file-list]');
    const dropzone = form.querySelector('[data-dropzone]');
    let files = [];
    let uploading = false;
    function renderFiles() {
      const transfer = new DataTransfer();
      files.forEach(file => transfer.items.add(file));
      input.files = transfer.files;
      fileList.replaceChildren();
      files.forEach((file, index) => {
        const li = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = file.name + ' · ' + (file.size / 1024 / 1024).toFixed(1) + ' MB';
        const remove = document.createElement('button');
        remove.type = 'button'; remove.className = 'btn btn-sm btn-link';
        remove.textContent = (english ? "Remove" : 'Rimuovi'); remove.setAttribute('aria-label', remove.textContent + ' ' + file.name);
        remove.onclick = () => { files.splice(index, 1); renderFiles(); };
        li.append(name, remove); fileList.append(li);
      });
    }
    function addFiles(next) {
      const added = [...files];
      for (const file of next) {
        if (!['application/pdf','image/jpeg','image/png','image/webp','image/heic','image/heif'].includes(file.type)) {
          announce((english ? 'Unsupported format: ' : 'Formato non supportato: ') + file.name, true); renderFiles(); return;
        }
        if (file.size > Number(form.dataset.maxBytes) || !file.size) {
          announce((english ? 'File is empty or too large: ' : 'File vuoto o troppo grande: ') + file.name, true); renderFiles(); return;
        }
        if (!added.some(f => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified)) added.push(file);
      }
      if (added.length > Number(form.dataset.maxFiles)) { announce(english ? 'Maximum ' + form.dataset.maxFiles + ' files.' : 'Puoi caricare al massimo ' + form.dataset.maxFiles + ' file.', true); renderFiles(); return; }
      files = added; renderFiles(); announce('');
    }
    input.addEventListener('change', () => addFiles([...input.files]));
    dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('is-dragging'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragging'));
    dropzone.addEventListener('drop', e => { e.preventDefault(); dropzone.classList.remove('is-dragging'); if (!uploading) addFiles([...e.dataTransfer.files]); });
    textarea.addEventListener('input', () => {
      const n = textarea.value.split(/\r?\n/).filter(line => line.trim()).length;
      form.querySelector('[data-line-count]').textContent = n + (english ? ' lines · maximum ' : ' righe · massimo ') + form.dataset.maxLines;
    });
    form.addEventListener('submit', e => {
      e.preventDefault();
      if (uploading) return;
      if (!textarea.value.trim() && !files.length) { announce(english ? 'Enter a payment or choose a receipt.' : 'Scrivi almeno un pagamento oppure scegli una ricevuta.', true); textarea.focus(); return; }
      uploading = true; announce('');
      const payload = new FormData(form);
      const controls = [...form.querySelectorAll('input,textarea,select,button')];
      controls.forEach(el => el.disabled = true);
      const progress = form.querySelector('[data-upload-progress]'); progress.hidden = false;
      const xhr = new XMLHttpRequest();
      xhr.open('POST', form.getAttribute('action')); xhr.setRequestHeader('Accept', 'application/json'); xhr.timeout = 120000;
      xhr.upload.onprogress = event => {
        if (event.lengthComputable) progress.querySelector('progress').value = event.loaded / event.total * 100;
        progress.querySelector('span').textContent = event.loaded === event.total ? (english ? "Saving draft..." : 'Salvataggio della bozza…') : (english ? 'Uploading files…' : 'Caricamento file…');
      };
      function fail(text) { uploading = false; controls.forEach(el => el.disabled = false); progress.hidden = true; announce(text, true); }
      xhr.onload = () => {
        let data; try { data = JSON.parse(xhr.responseText); } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300 && data && data.ok && data.redirect) window.location.assign(data.redirect);
        else fail(data?.error || (xhr.status === 413 ? (english ? "The upload is too large. Split the files into smaller batches." : 'Caricamento troppo grande. Dividi i file in più importazioni.') : (english ? "Upload failed. Your text and files are still here. Check your connection and sign-in session." : 'Caricamento non riuscito. Il testo e i file sono ancora qui; controlla la connessione e la sessione.')));
      };
      xhr.onerror = () => fail(english ? 'Connection lost. Your text and files are still here. You can try again.' : 'Connessione interrotta. Il testo e i file sono conservati: puoi riprovare.');
      xhr.ontimeout = () => fail((english ? "Saving takes too long. Check recent imports before you try again." : 'Il salvataggio impiega troppo tempo. Controlla le importazioni recenti prima di riprovare.'));
      xhr.send(payload);
    });
    return;
  }

  const importId = detail.dataset.assistedDetail;
  const review = detail.querySelector('[data-assisted-review]');
  const dirty = new Set();
  let filter = 'all';
  let timer;
  let processing = false;
  let saving = false;
  let refreshing = null;
  let rendering = false;
  function state() { return review.querySelector('[data-import-state]'); }
  function syncFilters() {
    let visible = 0;
    review.querySelectorAll('[data-item-id]').forEach(row => {
      row.hidden = filter !== 'all' && row.dataset.itemGroup !== filter;
      if (!row.hidden) visible += 1;
      if (dirty.has(row.dataset.itemId)) {
        const form = row.querySelector('[data-item-form]');
        if (form) {
          row.querySelector('.ap-status').textContent = (english ? "Unsaved changes" : 'Modifiche da salvare');
          const amount = form.elements.amount.value.trim();
          row.querySelector('.ap-item-value > strong').textContent = amount ? '€ ' + amount : '—';
          const client = form.elements.clientId.selectedOptions[0];
          if (client?.value) row.querySelector('.ap-item-identity > strong').textContent = client.textContent.replace(/\s· #\d+$/, '');
        }
      }
    });
    review.querySelectorAll('[data-filter]').forEach(button => {
      const active = button.dataset.filter === filter;
      button.classList.toggle('is-active', active); button.setAttribute('aria-pressed', String(active));
    });
    review.querySelector('[data-filter-empty]').hidden = visible > 0;
    const bulk = review.querySelector('[data-confirm-safe]'); if (bulk) bulk.disabled = dirty.size > 0 || saving;
    review.querySelector('[data-dirty-notice]').hidden = dirty.size === 0;
  }
  async function refresh() {
    if (refreshing) { await refreshing; return refresh(); }
    refreshing = (async () => {
      const response = await fetch('/payments/assistiti/' + importId + '?fragment=1', { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok || response.redirected) throw new Error('Impossibile aggiornare i risultati. Controlla la connessione o accedi di nuovo.');
      const template = document.createElement('template'); template.innerHTML = await response.text();
      if (!template.content.querySelector('[data-import-state]')) throw new Error('Risposta inattesa. Accedi di nuovo per continuare.');
      const focused = document.activeElement;
      const focusedRow = focused?.closest('[data-item-id]');
      const selection = focusedRow && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null;
      const protectedIds = new Set(dirty);
      if (focusedRow) protectedIds.add(focusedRow.dataset.itemId);
      let nextFocus = null;
      // Keep edits, while allowing fresh warnings and available actions to appear.
      review.querySelectorAll('[data-item-id]').forEach(old => {
        const next = template.content.querySelector('[data-item-id="' + old.dataset.itemId + '"]');
        if (!next) return;
        if (next.dataset.itemGroup === 'done') dirty.delete(old.dataset.itemId);
        else if (protectedIds.has(old.dataset.itemId)) {
          old.querySelectorAll('input, select, textarea').forEach(control => {
            const replacement = [...next.querySelectorAll('input, select, textarea')].find(el => el.name === control.name);
            if (!replacement) return;
            if (control.type === 'checkbox') replacement.checked = control.checked;
            else replacement.value = control.value;
            if (control === focused) nextFocus = replacement;
          });
        }
        if (old.querySelector('details').open) next.querySelector('details').open = true;
      });
      rendering = true;
      try { review.replaceChildren(template.content); } finally { rendering = false; }
      review.dispatchEvent(new Event("assisted:refresh", { bubbles: true }));
      syncFilters();
      if (nextFocus) {
        nextFocus.focus({ preventScroll: true });
        if (selection) nextFocus.setSelectionRange(...selection);
      }
    })();
    try { await refreshing; } finally { refreshing = null; }
  }
  async function jsonPost(url, body) {
    const response = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    let data; try { data = await response.json(); } catch (_) { throw new Error('Sessione scaduta o risposta non valida. Accedi di nuovo; la bozza è salvata.'); }
    if (!response.ok || !data.ok) throw new Error(data.error || 'Operazione non riuscita. Riprova.');
    return data;
  }
  function schedule(delay = 1500) { clearTimeout(timer); timer = setTimeout(work, delay); }
  async function work() {
    if (document.hidden || saving || processing) { schedule(3000); return; }
    if (state().dataset.working !== '1') return;
    processing = true;
    try {
      await jsonPost('/payments/assistiti/' + importId + '/process', new URLSearchParams());
      await refresh();
    } catch (err) { announce(err.message, true); }
    finally { processing = false; if (state().dataset.working === '1') schedule(3000); }
  }
  detail.addEventListener('input', event => {
    if (rendering) return;
    const form = event.target.closest('[data-item-form]');
    if (form) {
      const choice = form.querySelector('[data-price-choice]');
      if (event.target.name === 'amount' && choice && choice.value !== 'custom') choice.value = 'auto';
      const preview = form.querySelector('[data-price-preview]');
      if (preview && ['amount', 'clientId'].includes(event.target.name)) preview.textContent = choice?.value === 'custom' ? (english ? "Custom amount" : 'Importo personalizzato') : (english ? "We’ll match the price item when you save." : 'La voce verrà riconosciuta al salvataggio.');
      dirty.add(form.dataset.itemForm); syncFilters();
    }
  });
  detail.addEventListener('change', event => {
    if (rendering) return;
    const form = event.target.closest('[data-item-form]');
    if (form) {
      if (event.target.matches('[data-price-choice]')) {
        const option = event.target.selectedOptions[0];
        if (option?.dataset.amountCents != null) form.elements.amount.value = (Number(option.dataset.amountCents) / 100).toFixed(2).replace('.', ',');
        const preview = form.querySelector('[data-price-preview]');
        if (preview) preview.textContent = event.target.value === 'auto' ? (english ? "We’ll match the price item when you save." : 'La voce verrà riconosciuta al salvataggio.') : option.textContent;
      }
      dirty.add(form.dataset.itemForm); syncFilters();
    }
  });
  detail.addEventListener('click', event => {
    const button = event.target.closest('[data-filter]');
    if (button) { filter = button.dataset.filter; syncFilters(); }
  });
  detail.addEventListener('submit', async event => {
    const form = event.target.closest('[data-assisted-form]');
    if (!form) return;
    event.preventDefault(); event.stopPropagation();
    if (saving) return;
    if (form.hasAttribute('data-confirm') && !window.confirm(form.dataset.confirm)) return;
    const submitter = event.submitter;
    const data = new URLSearchParams(new FormData(form));
    if (submitter?.name) data.set(submitter.name, submitter.value);
    const url = submitter?.getAttribute('formaction') || form.getAttribute('action');
    const itemId = form.dataset.itemForm;
    saving = true; form.setAttribute('aria-busy', 'true');
    const buttons = [...form.querySelectorAll('button')]; buttons.forEach(b => b.disabled = true);
    let committed = false;
    try {
      const result = await jsonPost(url, data); committed = true;
      if (itemId) { dirty.delete(itemId); document.activeElement?.blur(); }
      announce(result.message || (result.status === 'created' ? 'Pagamento registrato.' : result.status === 'linked' ? 'Pagamento collegato.' : 'Modifiche salvate.'));
      await refresh();
    } catch (err) {
      announce((committed ? 'Operazione salvata. ' : '') + err.message, true);
      try { await refresh(); } catch (_) { /* Keep the editable draft on connection failure. */ }
    } finally {
      saving = false; form.removeAttribute('aria-busy'); buttons.forEach(b => b.disabled = false); syncFilters();
      if (state().dataset.working === '1') schedule(300);
    }
  }, true);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(300); });
  window.addEventListener('beforeunload', event => { if (dirty.size) { event.preventDefault(); event.returnValue = ''; } });
  syncFilters(); schedule(200);
})();
