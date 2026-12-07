(() => {
  const signup = document.querySelector("[data-promotion-signup]");
  if (signup) {
    const { offerId, planCode } = signup.elements;
    function updatePlans() {
      const template = signup.querySelector('template[data-plans="' + offerId.value + '"]');
      planCode.replaceChildren(template ? template.content.cloneNode(true) : new Option("Seleziona un’offerta", ""));
    }
    offerId.addEventListener("change", updatePlans);
    updatePlans();
  }

  for (const link of document.querySelectorAll("[data-copy-promotion]")) {
    link.addEventListener("click", async event => {
      if (!navigator.clipboard) return;
      event.preventDefault();
      try {
        await navigator.clipboard.writeText(link.href);
        link.textContent = "Link copiato";
      } catch {
        location.assign(link.href);
      }
    });
  }

  function setupPaymentPromotions(root) {
  for (const form of root.querySelectorAll("[data-payment-form], [data-assisted-form]")) {
    const box = form.querySelector("[data-payment-promotion]");
    if (!box || box.dataset.ready) continue;
    box.dataset.ready = "1";
    const { clientId, promotionInstallmentId, amount, competenceMonth } = form.elements;
    const ordinary = form.querySelectorAll("[data-promotion-ordinary]");
    let controller;
    function applyInstallment() {
      const option = promotionInstallmentId.selectedOptions[0];
      const isPromotion = Boolean(option?.value);
      for (const element of ordinary) element.hidden = isPromotion;
      if (amount && form.matches("[data-payment-form]")) {
        if (isPromotion) {
          amount.value = (Number(option.dataset.cents) / 100).toFixed(2).replace(".", ",");
          if (amount.type === "number") amount.value = amount.value.replace(",", ".");
        }
        amount.required = !isPromotion;
        amount.readOnly = isPromotion;
      }
      if (competenceMonth && form.matches("[data-payment-form]")) competenceMonth.disabled = isPromotion;
      if (form.matches("[data-payment-form]")) form.dispatchEvent(new Event("promotionchange"));
    }
    async function loadInstallments() {
      const selected = promotionInstallmentId.value || promotionInstallmentId.dataset.selected;
      controller?.abort();
      controller = new AbortController();
      promotionInstallmentId.length = 1;
      box.hidden = true;
      applyInstallment();
      if (!clientId.value) { applyInstallment(); return; }
      const requested = controller;
      try {
        const response = await fetch("/payments/promotion-installments?clientId=" + encodeURIComponent(clientId.value), { signal: requested.signal });
        if (!response.ok) return;
        const lines = await response.json();
        if (requested !== controller || !box.isConnected) return;
        for (const line of lines) {
          const label = line.name + " · rata " + line.position + " · " +
            new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR" }).format(line.amountCents / 100);
          const option = new Option(label, line.id, false, String(line.id) === selected);
          option.dataset.cents = line.amountCents;
          promotionInstallmentId.add(option);
        }
        box.hidden = !lines.length;
        applyInstallment();
      } catch (error) {
        if (error.name !== "AbortError") applyInstallment();
      }
    }
    clientId.addEventListener("change", loadInstallments);
    promotionInstallmentId.addEventListener("change", applyInstallment);
    if (form.matches("[data-payment-form]")) loadInstallments();
    else {
      const details = form.closest("details");
      if (details?.open) loadInstallments();
      else details?.addEventListener("toggle", () => { if (details.open) loadInstallments(); }, { once: true });
    }
  }

  }
  setupPaymentPromotions(document);
  document.addEventListener("assisted:refresh", event => setupPaymentPromotions(event.target));

  const editor = document.querySelector("[data-promotion-editor]");
  if (!editor) return;
  let nextIndex = 1000;
  function append(template, target, placeholder) {
    target.insertAdjacentHTML("beforeend", template.innerHTML.replaceAll(placeholder, String(nextIndex++)));
    return target.lastElementChild;
  }
  function addOffer() {
    const offer = append(editor.querySelector("#promotion-offer"), editor.querySelector("[data-promotion-offers]"), "__offer__");
    offer.open = true;
    return offer;
  }
  function addPlan(offer) {
    return append(offer.querySelector("[data-plan-template]"), offer.querySelector("[data-plans-list]"), "__plan__");
  }
  function addLine(plan) {
    return append(plan.querySelector("[data-line-template]"), plan.querySelector("[data-lines-list]"), "__line__");
  }
  function field(container, name) {
    return [...container.querySelectorAll("input, select, textarea")].find(input => input.name.endsWith("[" + name + "]"));
  }
  function fill(container, name, value) {
    const input = field(container, name);
    if (input && value != null && value !== "") input.value = value;
  }
  function money(cents) {
    return cents == null ? "" : (cents / 100).toFixed(2);
  }
  editor.addEventListener("input", event => {
    const offer = event.target.closest("[data-offer]");
    if (offer && event.target === field(offer, "name")) offer.querySelector("[data-offer-heading]").textContent = event.target.value || "Dettagli offerta";
  });
  editor.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    const offer = button.closest("[data-offer]");
    const plan = button.closest("[data-promotion-plan]");
    if (button.matches("[data-add-offer]")) field(addOffer(), "name").focus();
    if (button.matches("[data-add-plan]")) field(addPlan(offer), "name").focus();
    if (button.matches("[data-add-line]")) field(addLine(plan), "amount").focus();
    if (button.matches("[data-remove-offer]")) offer.remove();
    if (button.matches("[data-remove-plan]")) plan.remove();
    if (button.matches("[data-remove-line]")) button.closest("[data-promotion-line]").remove();
  });
  editor.addEventListener("invalid", event => {
    for (let section = event.target.closest("details"); section; section = section.parentElement.closest("details")) section.open = true;
  }, true);

  const extract = document.querySelector("[data-promotion-extract]");
  if (!extract) return;
  const sources = editor.querySelector("[data-promotion-sources]");
  const status = extract.querySelector("[data-extract-status]");
  function merge(source) {
    if ([...sources.querySelectorAll("input")].some(input => input.value === source.token)) return;
    const { campaign, offers, warnings } = source.extraction;
    for (const key of ["name", "startsAt", "endsAt", "description"]) {
      if (!editor.elements[key].value && campaign[key]) editor.elements[key].value = campaign[key];
      else if (campaign[key] && editor.elements[key].value !== campaign[key]) warnings.push("Valore diverso nel materiale per " + ({ name: "nome", startsAt: "apertura", endsAt: "chiusura", description: "descrizione" })[key] + " · " + campaign[key]);
    }
    for (const item of offers) {
      const existing = [...editor.querySelectorAll("[data-offer]")].find(offer => item.name && field(offer, "name").value.trim().toLowerCase() === item.name.toLowerCase());
      const offer = existing || [...editor.querySelectorAll("[data-offer]")].find(offer => !field(offer, "name").value.trim()) || addOffer();
      const values = { ...item, price: money(item.priceCents), basePrice: money(item.basePriceCents) };
      for (const key of ["name", "audience", "coverage", "startsOn", "endsOn", "price", "basePrice", "description"]) {
        if (!existing || !field(offer, key).value) fill(offer, key, values[key]);
        else if (values[key] && field(offer, key).value !== values[key]) warnings.push(item.name + " · valori diversi nelle fonti, verifica l’offerta.");
      }
      for (const [service, value] of Object.entries(item.services)) {
        const input = offer.querySelector('[name$="[services][' + service + ']"]');
        if (input && !input.value) input.value = value;
      }
      if (!offer.querySelector("[data-promotion-plan]") && item.installments.length > 1) {
        const plan = addPlan(offer);
        fill(plan, "name", "Pagamento a rate");
        item.installments.forEach((installment, index) => {
          const row = index ? addLine(plan) : plan.querySelector("[data-promotion-line]");
          fill(row, "amount", money(installment.cents));
          fill(row, "due", installment.due === "join" ? "" : installment.due);
        });
      }
      offer.querySelector("[data-offer-heading]").textContent = item.name || "Dettagli offerta";
    }
    const details = document.createElement("details");
    const heading = document.createElement("summary");
    heading.textContent = "Fonte · " + source.name;
    const token = document.createElement("input");
    token.type = "hidden";
    token.name = "sources[]";
    token.value = source.token;
    const list = document.createElement("ul");
    for (const value of new Set([...warnings, ...offers.map(item => item.evidence)].filter(Boolean))) {
      const line = document.createElement("li");
      line.textContent = value;
      list.append(line);
    }
    details.append(heading, token, list);
    sources.append(details);
  }

  async function resize(file) {
    if (file.size <= 2900000) return file;
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1700 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.84));
    if (!blob || blob.size > 2900000) throw new Error("Immagine troppo grande.");
    return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" });
  }

  extract.addEventListener("submit", async event => {
    event.preventDefault();
    const entered = extract.elements.text.value.trim();
    const files = [...extract.elements.images.files];
    const total = files.length + Number(Boolean(entered));
    if (total < 1 || total > 12) {
      status.textContent = total ? (document.documentElement.lang === "en" ? "Analyze up to 12 sources at a time." : "Analizza al massimo 12 fonti per volta.") : (document.documentElement.lang === "en" ? "Add text or an image." : "Aggiungi il testo o un’immagine.");
      return;
    }
    const button = extract.querySelector("button");
    button.disabled = true;
    let completed = 0;
    try {
      for (const input of [...(entered ? [entered] : []), ...files]) {
        status.textContent = "Analisi fonte " + (completed + 1) + " di " + total + "…";
        const data = new FormData();
        if (typeof input === "string") data.set("text", input);
        else data.set("image", await resize(input));
        const response = await fetch("/promozioni/analisi", { method: "POST", body: data });
        const source = await response.json();
        if (!response.ok) throw new Error(source.error || "Analisi non disponibile.");
        if (source.campaignId) {
          status.textContent = "Una fonte è già associata alla campagna " + source.campaignId + ". Puoi aprirla dalla pagina Promozioni.";
        }
        merge(source);
        completed++;
      }
      status.textContent = (document.documentElement.lang === "en" ? "Analyzed material. Check the data and save the draft." : "Materiale analizzato. Verifica i dati e salva la bozza.");
    } catch (error) {
      status.textContent = String(error.message || "Analisi non disponibile.") + " Fonti completate: " + completed + ".";
    } finally {
      button.disabled = false;
    }
  });
})();
