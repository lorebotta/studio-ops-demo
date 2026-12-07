// public/js/main.js
// Piccoli helper front-end (nessuna dipendenza)
(function () {
  // --------- Utils ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function setDisabled(el, disabled) {
    if (!el) return;
    el.disabled = !!disabled;
    el.classList.toggle("disabled", !!disabled);
  }

  function show(el, visible) {
    if (!el) return;
    el.style.display = visible ? "" : "none";
  }

  function closestCol(el) {
    if (!el) return null;
    return (
      el.closest(
        ".col, .col-12, .col-md-2, .col-md-3, .col-md-4, .col-md-5, .col-md-6, .col-md-7, .col-lg-5, .col-lg-6",
      ) || el.parentElement
    );
  }

  function setRequired(el, required) {
    if (!el) return;
    if (required) el.setAttribute("required", "required");
    else el.removeAttribute("required");
  }

  // --------- Navbar: link attivo ----------
  const path = window.location.pathname || "/";
  const PAYMENT_FORM_TOKEN_KEY = "cmc_payment_form_token";
  const PAYMENT_FORM_TOKEN_TS_KEY = "cmc_payment_form_token_ts";
  const PAYMENT_FORM_TOKEN_TTL_MS = 10 * 60 * 1000;
  const safeSessionStorage = (() => {
    try {
      if (!("sessionStorage" in window)) return null;
      const key = "__cmc_storage_check__";
      window.sessionStorage.setItem(key, "1");
      window.sessionStorage.removeItem(key);
      return window.sessionStorage;
    } catch (_) {
      return null;
    }
  })();

  function sessionGet(key) {
    if (!safeSessionStorage) return null;
    try {
      return safeSessionStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function sessionSet(key, value) {
    if (!safeSessionStorage) return;
    try {
      safeSessionStorage.setItem(key, value);
    } catch (_) {}
  }

  function sessionRemove(key) {
    if (!safeSessionStorage) return;
    try {
      safeSessionStorage.removeItem(key);
    } catch (_) {}
  }

  if (!path.startsWith("/payments/new")) {
    sessionRemove(PAYMENT_FORM_TOKEN_KEY);
    sessionRemove(PAYMENT_FORM_TOKEN_TS_KEY);
  }

  const navLinks = $$(".navbar-cmc .nav-link");
  navLinks.forEach((a) => {
    const href = a.getAttribute("href");
    if (!href) return;

    const isHome = href === "/" && path === "/";
    const isSection = href !== "/" && path.startsWith(href);
    if (isHome || isSection) a.classList.add("active");
  });

  document.addEventListener('click', function(event) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest && event.target.closest('a[href]');
    if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
    const destination = new URL(link.href, window.location.href);
    if (destination.origin !== window.location.origin || destination.protocol !== 'https:' && destination.protocol !== 'http:') return;
    if (destination.pathname === window.location.pathname && destination.search === window.location.search) return;
    document.body.classList.add('cmc-navigating');
  });
  window.addEventListener('pageshow', function() { document.body.classList.remove('cmc-navigating'); });

  // --------- Sanitizza telefono ----------
  const phoneInputs = $$("input[data-phone]");
  phoneInputs.forEach((i) => {
    i.addEventListener("input", () => {
      i.value = i.value.replace(/[^0-9+ ]/g, "");
    });
  });

  // --------- Conferme (delete ecc.) ----------
  // Gestione centralizzata delle conferme per eliminazioni e azioni sensibili.
  document.addEventListener("submit", (e) => {
    const form = e.target && e.target.closest
      ? e.target.closest("form[data-confirm]")
      : null;
    if (!form) return;
    const msg = form.getAttribute("data-confirm") || "Confermi?";
    if (!confirm(msg)) e.preventDefault();
  });

  // --------- Scroll su alert (deferred per non bloccare paint) ----------
  requestAnimationFrame(function() {
    var firstAlert = $(".alert");
    if (firstAlert) {
      var rect = firstAlert.getBoundingClientRect();
      if (rect.top < 0 || rect.top > window.innerHeight) {
        firstAlert.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }
  });

  // --------- Auto-dismiss flash toasts ----------
  $$("[data-auto-dismiss]").forEach((el) => {
    const ms = Number(el.getAttribute("data-auto-dismiss")) || 4000;
    setTimeout(() => {
      el.classList.add("cmc-toast-out");
      setTimeout(() => el.remove(), 260);
    }, ms);
  });

  // =========================================================
  //  UX “a prova di mamma”: clienti (new/edit) e sessioni (new)
  // =========================================================

  function setupClientForm(form) {
    if (!form) return;

    const status = $('select[name="status"]', form);
    const trialType = $('select[name="trialType"]', form);

    const service = $('select[name="service"]', form);
    const instructor = $('select[name="instructor"]', form);

    const planKind = $('select[name="planKind"]', form);
    const startDate = $('input[name="startDate"]', form);
    const endDate = $('input[name="endDate"]', form);

    const weeklyFrequency = $('input[name="weeklyFrequency"]', form);

    const packageTotal = $('input[name="packageTotal"]', form);
    const packageRemaining = $('input[name="packageRemaining"]', form);

    const trialTypeCol = closestCol(trialType);
    const pkgTotalCol = closestCol(packageTotal);
    const pkgRemainCol = closestCol(packageRemaining);

    const freqCol = closestCol(weeklyFrequency);

    function applyRules() {
      const st = status ? status.value : null;
      const srv = service ? service.value : null;
      const pk = planKind ? planKind.value : null;

      const inTrial = st === "trial";
      show(trialTypeCol, inTrial);
      if (trialType) {
        if (!inTrial) trialType.value = "none";
        else if (!trialType.value || trialType.value === "none")
          trialType.value = "free";
      }

      // Il counseling è tenuto solo da Aurora.
      if (instructor) {
        if (srv === "counseling") instructor.value = "aurora";
        instructor.querySelectorAll("option").forEach((option) => {
          option.disabled = srv === "counseling" && option.value !== "aurora";
        });
      }

      const isPackage = pk === "package";
      show(pkgTotalCol, isPackage);
      show(pkgRemainCol, isPackage);

      if (!isPackage) {
        if (packageTotal) packageTotal.value = "0";
        if (packageRemaining) packageRemaining.value = "0";
      }

      show(freqCol, true);

      setRequired(endDate, false);
      setRequired(startDate, false);
    }

    [status, trialType, service, instructor, planKind].forEach((el) => {
      if (!el) return;
      el.addEventListener("change", applyRules);
    });

    applyRules();
  }

  const ACTIVITY_DEFAULTS = {
    counseling: { durationMinutes: 60, capacity: 1 },
    matwork: { durationMinutes: 60, capacity: 9 },
    reformer: { durationMinutes: 60, capacity: 2 },
    prepost: { durationMinutes: 60, capacity: 9 },
  };

  function activityField(root, field, tag) {
    const tagPrefix = tag ? `${tag}` : "";
    return $(
      `${tagPrefix}[name="${field}"], ${tagPrefix}[name$="[${field}]"]`,
      root,
    );
  }

  function formatClock(totalMinutes) {
    if (!Number.isFinite(totalMinutes) || totalMinutes >= 24 * 60) return "";
    const hours = String(Math.floor(totalMinutes / 60)).padStart(2, "0");
    const minutes = String(totalMinutes % 60).padStart(2, "0");
    return `${hours}:${minutes}`;
  }

  function setupActivityForm(root) {
    if (!root || root.dataset.activityFormReady === "1") return;
    root.dataset.activityFormReady = "1";

    const service = activityField(root, "service", "select");
    const instructor = activityField(root, "instructor", "select");
    const startTime = activityField(root, "startTime", "input");
    const duration = activityField(root, "durationMinutes", "input");
    const capacity = activityField(root, "capacity", "input");
    const customize = $("[data-activity-customize]", root);
    const customFields = $("[data-activity-custom-fields]", root);
    const capacityField = $("[data-activity-capacity-field]", root);
    const defaultSummary = $("[data-activity-default-summary]", root);
    const capacityHelp = $("[data-activity-capacity-help]", root);
    const endPreview = $("[data-activity-end-preview]", root);
    if (!service) return;

    let previousService = service.value;

    function currentDefaults() {
      return ACTIVITY_DEFAULTS[service.value] || ACTIVITY_DEFAULTS.matwork;
    }

    function updateEndPreview() {
      if (!endPreview) return;
      const startMatch = String(startTime ? startTime.value : "").match(
        /^([01]\d|2[0-3]):([0-5]\d)$/,
      );
      if (!startMatch) {
        endPreview.textContent = "Inserisci l’ora di inizio.";
        return;
      }
      const defaults = currentDefaults();
      const customDuration =
        customize && customize.checked && duration
          ? Number(duration.value)
          : null;
      const selectedDuration =
        Number.isFinite(customDuration) && customDuration > 0
          ? customDuration
          : defaults.durationMinutes;
      const startMinutes = Number(startMatch[1]) * 60 + Number(startMatch[2]);
      const end = formatClock(startMinutes + selectedDuration);
      endPreview.textContent = end
        ? `Fine prevista: ${end}`
        : (document.documentElement.lang === "en" ? "The duration exceeds the end of the day." : "La durata supera la fine della giornata.");
      endPreview.classList.toggle("is-invalid", !end);
    }

    function applyRules(options) {
      const serviceChanged = !!(options && options.serviceChanged);
      const defaults = currentDefaults();
      const counseling = service.value === "counseling";
      const isCustomized = !!(customize && customize.checked);
      const previousDefaults =
        ACTIVITY_DEFAULTS[previousService] || ACTIVITY_DEFAULTS.matwork;

      if (serviceChanged && capacity) {
        const currentCapacity = Number(capacity.value);
        if (
          !isCustomized ||
          currentCapacity === previousDefaults.capacity ||
          previousService === "counseling"
        ) {
          capacity.value = String(defaults.capacity);
        }
      } else if (!isCustomized && capacity) {
        capacity.value = String(defaults.capacity);
      }
      if (!isCustomized && duration) {
        duration.value = String(defaults.durationMinutes);
      }

      if (instructor) {
        // Il counseling è tenuto solo da Aurora.
        instructor.querySelectorAll("option").forEach((option) => {
          option.disabled = counseling && option.value !== "aurora";
        });
        if (counseling) {
          if (instructor.value !== "aurora") {
            instructor.dataset.previousValue = instructor.value;
          }
          instructor.value = "aurora";
        } else {
          if (
            previousService === "counseling" &&
            instructor.dataset.previousValue
          ) {
            instructor.value = instructor.dataset.previousValue;
          }
        }
      }

      if (customFields) customFields.hidden = !isCustomized;
      if (duration) setDisabled(duration, !isCustomized);
      if (capacity) {
        if (counseling) capacity.value = "1";
        setDisabled(capacity, !isCustomized || counseling);
      }
      if (capacityField) capacityField.hidden = counseling;

      if (defaultSummary) {
        defaultSummary.textContent =
          `${defaults.durationMinutes} minuti · ${defaults.capacity} ` +
          (defaults.capacity === 1 ? "partecipante" : "partecipanti");
      }
      if (capacityHelp) {
        capacityHelp.textContent = `Predefinito: ${defaults.capacity}.`;
      }

      previousService = service.value;
      updateEndPreview();
    }

    service.addEventListener("change", function () {
      applyRules({ serviceChanged: true });
    });
    if (customize) customize.addEventListener("change", applyRules);
    if (startTime) startTime.addEventListener("input", updateEndPreview);
    if (duration) duration.addEventListener("input", updateEndPreview);
    applyRules();
  }

  function setupSessionForm(form) {
    setupActivityForm(form);
  }

  function setupCoursePresetForm(form) {
    setupActivityForm(form);
  }

  function setupCoursePresetBuilder(form) {
    if (!form || form.dataset.presetBuilderReady === "1") return;
    form.dataset.presetBuilderReady = "1";

    const rowsContainer = $("[data-course-preset-rows]", form);
    const rowTemplate = $("[data-course-preset-row-template]", form);
    const addButton = $("[data-course-preset-add]", form);
    const total = $("[data-course-preset-total]", form);
    const totalLabel = $("[data-course-preset-total-label]", form);
    if (!rowsContainer || !rowTemplate || !addButton) return;

    let nextIndex = $$("[data-course-preset-row]", rowsContainer).length;

    function updateBuilder() {
      const rows = $$("[data-course-preset-row]", rowsContainer);
      rows.forEach(function (row, index) {
        const number = $("[data-course-preset-row-number]", row);
        const label = $("[data-course-preset-row-label]", row);
        const remove = $("[data-course-preset-remove]", row);
        if (number) number.textContent = String(index + 1);
        if (label) label.textContent = `Fascia ${index + 1}`;
        if (remove) remove.hidden = rows.length === 1;
      });

      const selectedDays = $$(
        'input[type="checkbox"][name*="[dayOfWeek]"]:checked',
        rowsContainer,
      ).length;
      if (total) total.textContent = String(selectedDays);
      if (totalLabel) {
        totalLabel.textContent =
          selectedDays === 1
            ? (document.documentElement.lang === "en" ? "ready course to create" : "corso pronto da creare")
            : (document.documentElement.lang === "en" ? "Courses ready to create" : "corsi pronti da creare");
      }
      addButton.disabled = rows.length >= 30;
      addButton.title =
        rows.length >= 30
          ? (document.documentElement.lang === "en" ? "You've reached the limit of 30 life bands." : "Hai raggiunto il limite di 30 fasce per salvataggio.")
          : "";
    }

    function wireRow(row) {
      setupActivityForm(row);
      const remove = $("[data-course-preset-remove]", row);
      if (remove) {
        remove.addEventListener("click", function () {
          row.remove();
          updateBuilder();
        });
      }
      $$('input[type="checkbox"][name*="[dayOfWeek]"]', row).forEach(
        function (checkbox) {
          checkbox.addEventListener("change", updateBuilder);
        },
      );
    }

    $$("[data-course-preset-row]", rowsContainer).forEach(wireRow);
    addButton.addEventListener("click", function () {
      const html = rowTemplate.innerHTML.replaceAll(
        "__INDEX__",
        String(nextIndex++),
      );
      const wrapper = document.createElement("div");
      wrapper.innerHTML = html.trim();
      const row = wrapper.firstElementChild;
      if (!row) return;
      rowsContainer.appendChild(row);
      wireRow(row);
      updateBuilder();
      const firstField = $("select, input", row);
      if (firstField) firstField.focus();
    });

    form.addEventListener("submit", function (event) {
      const rows = $$("[data-course-preset-row]", rowsContainer);
      const incompleteRow = rows.find(
        function (row) {
          return !$$(
            'input[type="checkbox"][name*="[dayOfWeek]"]:checked',
            row,
          ).length;
        },
      );

      function stopOn(field, message, eventName) {
        if (!field) return;
        event.preventDefault();
        field.setCustomValidity(message);
        field.reportValidity();
        field.scrollIntoView({ behavior: "smooth", block: "center" });
        field.addEventListener(
          eventName || "input",
          function () {
            field.setCustomValidity("");
          },
          { once: true },
        );
      }

      if (incompleteRow) {
        stopOn(
          $(
            'input[type="checkbox"][name*="[dayOfWeek]"]',
            incompleteRow,
          ),
          "Seleziona almeno un giorno per questa fascia.",
          "change",
        );
        return;
      }

      const selectedDays = $$(
        'input[type="checkbox"][name*="[dayOfWeek]"]:checked',
        rowsContainer,
      );
      if (selectedDays.length > 100) {
        stopOn(
          selectedDays[100],
          "Puoi creare al massimo 100 corsi per salvataggio.",
          "change",
        );
        return;
      }

      for (const row of rows) {
        const activeFrom = activityField(row, "activeFrom", "input");
        const activeTo = activityField(row, "activeTo", "input");
        if (
          activeFrom &&
          activeTo &&
          activeFrom.value &&
          activeTo.value &&
          activeTo.value < activeFrom.value
        ) {
          stopOn(
            activeTo,
            "La fine validità non può precedere l’inizio.",
          );
          return;
        }

        const rowStart = activityField(row, "startTime", "input");
        const rowDuration = activityField(row, "durationMinutes", "input");
        const rowService = activityField(row, "service", "select");
        const rowCustomize = $("[data-activity-customize]", row);
        const startMatch = String(rowStart ? rowStart.value : "").match(
          /^([01]\d|2[0-3]):([0-5]\d)$/,
        );
        if (!startMatch) continue;
        const defaults =
          ACTIVITY_DEFAULTS[rowService ? rowService.value : "matwork"] ||
          ACTIVITY_DEFAULTS.matwork;
        const requestedDuration =
          rowCustomize && rowCustomize.checked && rowDuration
            ? Number(rowDuration.value)
            : defaults.durationMinutes;
        const durationMinutes =
          Number.isFinite(requestedDuration) && requestedDuration > 0
            ? requestedDuration
            : defaults.durationMinutes;
        const startMinutes =
          Number(startMatch[1]) * 60 + Number(startMatch[2]);
        if (startMinutes + durationMinutes >= 24 * 60) {
          stopOn(
            rowStart,
            "Questa durata supera la fine della giornata.",
          );
          const clearTimeError = function () {
            rowStart.setCustomValidity("");
          };
          if (rowDuration) {
            rowDuration.addEventListener("input", clearTimeError, {
              once: true,
            });
          }
          if (rowService) {
            rowService.addEventListener("change", clearTimeError, {
              once: true,
            });
          }
          return;
        }
      }
    });
    updateBuilder();
  }

  // =========================================================
  //  Nuovo pagamento: auto-compila + riepilogo in alto
  // =========================================================

  function setupPaymentForm(form) {
    if (!form) return;

    var clientSel = $('select[name="clientId"]', form);
    var dateInput = $('input[name="date"]', form);
    var competenceMonthInput = $('input[name="competenceMonth"]', form);
    var serviceSel = $('select[name="service"]', form);
    var instructorSel = $('select[name="instructor"]', form);
    var priceItemSel = $("#priceItemKey", form);
    var amountInput = $("#amountInput", form);
    var customToggle = $("#customAmountToggle", form);
    var customFlag = $("#customAmountFlag", form);
    var applyRenewalFlag = $("#applyRenewalFlag", form);
    var applyRenewalToggle = $("[data-apply-renewal-toggle]", form);
    var renewalPreview = $("[data-payment-renewal-preview]", form);
    var gapPolicyWrap = $("[data-payment-gap-policy-wrap]", form);
    var gapPolicySel = $("[data-payment-gap-policy]", form);

    var root = form.closest("main") || document;
    var sumClient = $('[data-pay-summary="client"]', root);
    var sumService = $('[data-pay-summary="service"]', root);
    var sumInstructor = $('[data-pay-summary="instructor"]', root);
    var sumPriceItem = $('[data-pay-summary="priceItem"]', root);
    var sumAmount = $('[data-pay-summary="amount"]', root);

    if (!clientSel || !serviceSel || !instructorSel) return;

    function labelService(v) {
      return (
        {
          counseling: "Counseling",
          matwork: "Pilates Matwork",
          reformer: "Pilates Reformer",
          prepost: "Pre/Post Parto",
        }[v] || "-"
      );
    }

    function labelInstructor(v) {
      return (
        {
          aurora: "Aurora",
          diana: "Diana",
          iris: "Iris",
          livia: "Livia",
        }[v] || "-"
      );
    }

    function isCustomMode() {
      return customToggle && customToggle.checked;
    }

    function isApplyRenewalEnabled() {
      if (!applyRenewalToggle) return true;
      return !!applyRenewalToggle.checked;
    }

    function isoToUtcDate(iso) {
      var s = String(iso || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
      var p = s.split("-");
      var y = Number(p[0]);
      var m = Number(p[1]);
      var d = Number(p[2]);
      if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
        return null;
      }
      return new Date(Date.UTC(y, m - 1, d));
    }

    function utcDateToIso(d) {
      if (!d || !(d instanceof Date) || Number.isNaN(d.getTime())) return "";
      return d.toISOString().slice(0, 10);
    }

    function addCalendarMonths(iso, months) {
      var start = isoToUtcDate(iso);
      if (!start) return "";
      var totalMonths = Number(months || 0);
      if (!Number.isFinite(totalMonths) || totalMonths <= 0) {
        return utcDateToIso(start);
      }
      totalMonths = Math.trunc(totalMonths);

      var year = start.getUTCFullYear();
      var month = start.getUTCMonth();
      var day = start.getUTCDate();

      var targetMonthStart = new Date(Date.UTC(year, month + totalMonths, 1));
      var lastDay = new Date(
        Date.UTC(
          targetMonthStart.getUTCFullYear(),
          targetMonthStart.getUTCMonth() + 1,
          0,
        ),
      ).getUTCDate();
      targetMonthStart.setUTCDate(Math.min(day, lastDay));
      return utcDateToIso(targetMonthStart);
    }

    function subDays(iso, days) {
      var d = isoToUtcDate(iso);
      if (!d) return "";
      d.setUTCDate(d.getUTCDate() - Math.max(0, Number(days || 0)));
      return utcDateToIso(d);
    }

    function parseRenewalMonths() {
      if (!priceItemSel || isCustomMode()) return 0;
      var opt = priceItemSel.options[priceItemSel.selectedIndex];
      if (!opt || !opt.value) return 0;
      var n = Number(opt.getAttribute("data-renewal-months") || 0);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.trunc(n);
    }

    function applyCounselingRule() {
      if (serviceSel.value === "counseling") {
        instructorSel.value = "aurora";
        setDisabled(instructorSel, true);
      } else {
        setDisabled(instructorSel, false);
      }
    }

    function updateAmountSummary() {
      if (!sumAmount || !amountInput) return;
      var raw = String(amountInput.value || "").replace(",", ".").trim();
      var n = Number(raw);
      if (Number.isFinite(n) && n >= 0) {
        sumAmount.textContent = "EUR " + n.toFixed(2).replace(".", ",");
      } else {
        sumAmount.textContent = "-";
      }
    }

    function updateRenewalPreview() {
      if (applyRenewalFlag) {
        applyRenewalFlag.value = isApplyRenewalEnabled() ? "1" : "0";
      }
      if (!renewalPreview) return;

      if (form.elements.promotionInstallmentId?.value) {
        renewalPreview.textContent = (document.documentElement.lang === "en" ? "The coverage follows the conditions of the promotion." : "La copertura segue le condizioni della promozione.");
        show(gapPolicyWrap, false);
        setRequired(gapPolicySel, false);
        return;
      }

      if (!isApplyRenewalEnabled()) {
        renewalPreview.textContent =
          (document.documentElement.lang === "en" ? "Automatic renewal disabled for this payment." : "Rinnovo automatico disattivato per questo pagamento.");
        show(gapPolicyWrap, false);
        setRequired(gapPolicySel, false);
        return;
      }

      var clientOpt = clientSel.options[clientSel.selectedIndex];
      if (!clientOpt || !clientOpt.value) {
        renewalPreview.textContent = (document.documentElement.lang === "en" ? "Select a client." : "Seleziona un cliente.");
        show(gapPolicyWrap, false);
        setRequired(gapPolicySel, false);
        return;
      }

      var planKind = String(clientOpt.getAttribute("data-plan-kind") || "");
      if (planKind !== "monthly") {
        renewalPreview.textContent =
          "Piano a pacchetto: nessun rinnovo automatico.";
        show(gapPolicyWrap, false);
        setRequired(gapPolicySel, false);
        return;
      }

      var renewalMonths = parseRenewalMonths();
      if (renewalMonths <= 0) {
        renewalPreview.textContent = (document.documentElement.lang === "en" ? "This item does not extend the deadline." : "Questa voce non estende la scadenza.");
        show(gapPolicyWrap, false);
        setRequired(gapPolicySel, false);
        return;
      }

      var payDate = dateInput ? String(dateInput.value || "").trim() : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(payDate)) {
        renewalPreview.textContent = (document.documentElement.lang === "en" ? "Enter a valid payment date." : "Inserisci una data pagamento valida.");
        show(gapPolicyWrap, false);
        setRequired(gapPolicySel, false);
        return;
      }

      var oldEndDate = String(clientOpt.getAttribute("data-end-date") || "").trim();
      var expired = !!oldEndDate && oldEndDate < payDate;
      var selectedGapPolicy = gapPolicySel ? String(gapPolicySel.value || "") : "";
      var competenceMonth = competenceMonthInput ? competenceMonthInput.value : "";
      var differentMonth = competenceMonth && competenceMonth !== payDate.slice(0, 7);
      var requiresGap = expired && !differentMonth;

      show(gapPolicyWrap, requiresGap);
      setRequired(gapPolicySel, requiresGap);

      if (requiresGap && !selectedGapPolicy) {
        renewalPreview.textContent =
          (document.documentElement.lang === "en" ? "Client expired: Choose where to start before saving." : "Cliente scaduto: scegli da dove ripartire prima di salvare.");
        return;
      }

      var newEndDate = "";
      if (differentMonth) {
        var monthEnd = subDays(addCalendarMonths(competenceMonth + "-01", renewalMonths), 1);
        newEndDate = oldEndDate > monthEnd ? oldEndDate : monthEnd;
      } else if (requiresGap && selectedGapPolicy === "from_payment") {
        newEndDate = subDays(addCalendarMonths(payDate, renewalMonths), 1);
      } else if (oldEndDate) {
        newEndDate = addCalendarMonths(oldEndDate, renewalMonths);
      } else {
        newEndDate = subDays(addCalendarMonths(payDate, renewalMonths), 1);
      }

      var oldLabel = oldEndDate || "N/D";
      var modeLabel = differentMonth
        ? "mese di competenza"
        : requiresGap && selectedGapPolicy === "from_payment"
          ? "ripartenza da pagamento"
          : "continuita dalla scadenza";
      renewalPreview.textContent =
        "Fine piano: " +
        oldLabel +
        " -> " +
        (newEndDate || "N/D") +
        " (" +
        modeLabel +
        ").";
    }

    function applyPriceItemSelection() {
      if (!priceItemSel || !amountInput) return;

      if (isCustomMode()) {
        setDisabled(priceItemSel, true);
        amountInput.removeAttribute("readonly");
        if (customFlag) customFlag.value = "1";
        if (sumPriceItem) sumPriceItem.textContent = "Personalizzato";
        updateAmountSummary();
        updateRenewalPreview();
        return;
      }

      setDisabled(priceItemSel, false);
      amountInput.setAttribute("readonly", "readonly");
      if (customFlag) customFlag.value = "0";

      var opt = priceItemSel.options[priceItemSel.selectedIndex];
      if (!opt || !opt.value) {
        amountInput.value = "";
        if (sumPriceItem) sumPriceItem.textContent = "-";
        if (sumAmount) sumAmount.textContent = "-";
        updateRenewalPreview();
        return;
      }

      var cents = Number(opt.getAttribute("data-amount-cents") || 0);
      var euros = (cents / 100).toFixed(2).replace(".", ",");
      amountInput.value = euros;

      var label = String(opt.textContent || "").split(" - ")[0].trim();
      if (!label) {
        label = String(opt.textContent || "").split(" � ")[0].trim();
      }
      if (sumPriceItem) sumPriceItem.textContent = label || "-";
      updateAmountSummary();
      updateRenewalPreview();
    }

    function updateSummaryFromCurrent() {
      if (sumService) sumService.textContent = labelService(serviceSel.value);
      if (sumInstructor) {
        sumInstructor.textContent = labelInstructor(instructorSel.value);
      }

      var opt = clientSel.options[clientSel.selectedIndex];
      if (!opt || !opt.value) {
        if (sumClient) sumClient.textContent = "-";
        return;
      }
      var name = opt.getAttribute("data-name") || opt.textContent || "";
      var phone = opt.getAttribute("data-phone") || "";
      if (sumClient) {
        sumClient.textContent = (name || "-") + (phone ? " . " + phone : "");
      }
    }

    function fillFromClient() {
      var opt = clientSel.options[clientSel.selectedIndex];
      if (!opt || !opt.value) {
        updateSummaryFromCurrent();
        updateRenewalPreview();
        return;
      }

      var srv = opt.getAttribute("data-service") || "";
      var ins = opt.getAttribute("data-instructor") || "";

      if (srv) serviceSel.value = srv;
      if (ins) instructorSel.value = ins;

      applyCounselingRule();
      updateSummaryFromCurrent();
      updateRenewalPreview();
    }

    clientSel.addEventListener("change", fillFromClient);
    serviceSel.addEventListener("change", function () {
      applyCounselingRule();
      updateSummaryFromCurrent();
      updateRenewalPreview();
    });
    instructorSel.addEventListener("change", updateSummaryFromCurrent);

    if (priceItemSel) {
      priceItemSel.addEventListener("change", applyPriceItemSelection);
    }

    if (customToggle) {
      customToggle.addEventListener("change", applyPriceItemSelection);
    }

    if (amountInput) {
      amountInput.addEventListener("input", updateAmountSummary);
    }

    if (dateInput) {
      dateInput.addEventListener("change", updateRenewalPreview);
      dateInput.addEventListener("input", updateRenewalPreview);
    }
    form.addEventListener("promotionchange", updateRenewalPreview);
    if (competenceMonthInput) {
      competenceMonthInput.addEventListener("change", updateRenewalPreview);
      competenceMonthInput.addEventListener("input", updateRenewalPreview);
    }

    if (gapPolicySel) {
      gapPolicySel.addEventListener("change", updateRenewalPreview);
    }

    if (applyRenewalToggle) {
      applyRenewalToggle.addEventListener("change", updateRenewalPreview);
    }

    fillFromClient();
    updateSummaryFromCurrent();
    applyPriceItemSelection();
    updateRenewalPreview();
  }

  function setupPaymentTokenPersistence(form) {
    if (!form) return;
    var method = String(form.getAttribute("method") || "get").toLowerCase();
    var action = String(form.getAttribute("action") || "").trim();
    if (!(method === "post" && action === "/payments")) return;

    var tokenInput = $('input[name="_idempotencyToken"]', form);
    if (!tokenInput) return;

    var now = Date.now();
    var storedToken = String(sessionGet(PAYMENT_FORM_TOKEN_KEY) || "").trim();
    var storedTokenTs = Number(sessionGet(PAYMENT_FORM_TOKEN_TS_KEY) || 0);
    var isFreshToken =
      Number.isFinite(storedTokenTs) &&
      storedTokenTs > 0 &&
      now - storedTokenTs < PAYMENT_FORM_TOKEN_TTL_MS;

    if (path.startsWith("/payments/new")) {
      if (storedToken && isFreshToken) {
        tokenInput.value = storedToken;
      } else {
        var currentToken = String(tokenInput.value || "").trim();
        if (currentToken) {
          sessionSet(PAYMENT_FORM_TOKEN_KEY, currentToken);
          sessionSet(PAYMENT_FORM_TOKEN_TS_KEY, String(now));
        }
      }
    }

    form.addEventListener("submit", function () {
      var nextToken = String(tokenInput.value || "").trim();
      if (!nextToken) return;
      sessionSet(PAYMENT_FORM_TOKEN_KEY, nextToken);
      sessionSet(PAYMENT_FORM_TOKEN_TS_KEY, String(Date.now()));
    });
  }

  setupClientForm($('form[action="/clients"]'));
  setupClientForm($('form[action*="/clients/"][action*="_method=PUT"]'));
  setupSessionForm($('form[action="/sessions"]'));
  $$("form[data-course-preset-form]").forEach(setupCoursePresetForm);
  $$("form[data-course-preset-bulk-form]").forEach(setupCoursePresetBuilder);

  // Setup payment form (works for both new and edit forms)
  $$('form[data-payment-form="1"]').forEach(function (f) {
    setupPaymentForm(f);
    setupPaymentTokenPersistence(f);
  });

  // Priority 3: Universal saving state for all forms with data-saving-text buttons
  $$("form").forEach(function (f) {
    f.addEventListener("submit", function (e) {
      if (e.defaultPrevented) return;
      var savingBtns = $$("[data-saving-text]", f);
      savingBtns.forEach(function (btn) {
        var savingText = btn.getAttribute("data-saving-text");
        if (savingText) {
          btn.dataset.wasDisabled = String(btn.disabled);
          btn.dataset.originalText = btn.textContent;
          btn.textContent = savingText;
          btn.disabled = true;
          btn.classList.add("is-loading");
        }
      });
    });
  });

  const dangerButtons = $$(".btn-outline-danger");
  dangerButtons.forEach((btn) =>
    btn.addEventListener("click", () => btn.blur()),
  );

  function setupClientsBulk() {
    const form = $('[data-bulk-form="1"]');
    if (!form) return;

    const selectAll = $("[data-bulk-select-all]", form);
    const actionSel = $("[data-bulk-action]", form);
    const submitBtn = $("[data-bulk-submit]", form);
    const countEl = $("[data-bulk-count]", form);
    const checks = $$("[data-bulk-row-check]", form);
    const targetSelects = $$("[data-bulk-target]", form);
    const rows = $$("[data-bulk-row]", form);

    function selectedCount() {
      return checks.filter((c) => c.checked).length;
    }

    function updateRowsVisual() {
      checks.forEach((c) => {
        const row = c.closest("[data-bulk-row]");
        if (!row) return;
        row.classList.toggle("is-selected", c.checked);
      });
    }

    function updateActionTargets() {
      const action = actionSel ? String(actionSel.value || "") : "";
      targetSelects.forEach((sel) => {
        const target = String(sel.getAttribute("data-bulk-target") || "");
        const visible = target === action;
        sel.hidden = !visible;
        sel.disabled = !visible;
      });
    }

    function syncState() {
      const n = selectedCount();
      if (countEl) countEl.textContent = String(n);
      if (selectAll) {
        selectAll.checked = n > 0 && n === checks.length;
        selectAll.indeterminate = n > 0 && n < checks.length;
      }
      updateRowsVisual();
      updateActionTargets();

      const hasAction = !!(actionSel && actionSel.value);
      if (submitBtn) submitBtn.disabled = !(n > 0 && hasAction);
    }

    if (selectAll) {
      selectAll.addEventListener("change", () => {
        const on = !!selectAll.checked;
        checks.forEach((c) => {
          c.checked = on;
        });
        syncState();
      });
    }

    checks.forEach((c) => c.addEventListener("change", syncState));
    if (actionSel) actionSel.addEventListener("change", syncState);

    rows.forEach((row) => {
      row.addEventListener("click", (ev) => {
        const target = ev.target;
        if (!(target instanceof Element)) return;
        if (
          target.closest("a") ||
          target.closest("button") ||
          target.closest("input") ||
          target.closest("select") ||
          target.closest("label") ||
          target.closest("form") ||
          target.closest(".dropdown-menu") ||
          target.closest(".dropdown")
        ) {
          return;
        }
        const check = row.querySelector("[data-bulk-row-check]");
        if (!check) return;
        check.checked = !check.checked;
        syncState();
      });
    });

    syncState();
  }

  // Universal double-submit prevention (all pages)
  const onceForms = $$('form[data-once-submit="1"]');
  onceForms.forEach((f) => {
    var submitting = false;
    window.addEventListener('pageshow', function(event) {
      if (!event.persisted) return;
      submitting = false;
      f.removeAttribute('aria-busy');
    });
    f.addEventListener("submit", function (e) {
      if (e.defaultPrevented) return;
      if (submitting) {
        e.preventDefault();
        return;
      }
      submitting = true;
      f.setAttribute("aria-busy", "true");
      // Disabled submitters are omitted from the browser's form data. Preserve
      // the chosen action before disabling buttons (including formaction).
      var submitter = e.submitter;
      if (submitter) {
        if (submitter.hasAttribute("formaction")) f.setAttribute("action", submitter.formAction);
        if (submitter.hasAttribute("formmethod")) f.setAttribute("method", submitter.formMethod);
        if (submitter.name) {
          var actionInput = document.createElement("input");
          actionInput.type = "hidden";
          actionInput.name = submitter.name;
          actionInput.value = submitter.value;
          f.appendChild(actionInput);
        }
      }
      var btns = $$("button", f);
      btns.forEach(function (b) {
        if (!b.dataset.wasDisabled) b.dataset.wasDisabled = String(b.disabled);
        b.disabled = true;
        if (!b.getAttribute("type") || b.getAttribute("type") === "submit") {
          if (!b.dataset.originalText) b.dataset.originalText = b.textContent;
          b.textContent = b === submitter ? (b.dataset.savingText || "Attendere...") : b.textContent;
          b.classList.add("is-loading");
        }
      });
    });
  });

  window.addEventListener('pageshow', function(event) {
    if (!event.persisted) return;
    $$("button[data-was-disabled]").forEach(function(button) {
      button.disabled = button.dataset.wasDisabled === 'true';
      if (button.dataset.originalText) button.textContent = button.dataset.originalText;
      button.classList.remove('is-loading');
      delete button.dataset.wasDisabled;
      delete button.dataset.originalText;
    });
  });

  setupClientsBulk();

  // Da incassare: focus campo ricerca
  if (path.startsWith("/due-payments") || path.startsWith("/followups")) {
    const q = $("[data-focus-due-payments]") || $("[data-focus-followups]");
    if (q && window.innerWidth >= 768) q.focus();
  }

  // =========================================================
  //  PUSH NOTIFICATIONS (PWA)
  // =========================================================

  function pushSupported() {
    return (
      "serviceWorker" in navigator &&
      "PushManager" in window &&
      "Notification" in window
    );
  }

  function isStandalonePWA() {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true
    );
  }

  async function fetchJsonSafe(url, options) {
    const r = await fetch(url, options);
    const ct = String(r.headers.get("content-type") || "");
    if (!ct.includes("application/json")) {
      throw new Error("Risposta non valida (non JSON).");
    }
    const j = await r.json();
    return { r, j };
  }

  async function fetchVapidPublicKey() {
    const { r, j } = await fetchJsonSafe("/push/vapidPublicKey", {
      credentials: "include",
      headers: { Accept: "application/json" },
    });

    if (!r.ok) throw new Error("Chiave push non disponibile.");
    if (!j || !j.publicKey) throw new Error("Chiave push non configurata.");
    return j.publicKey;
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding)
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    const rawData = atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i)
      outputArray[i] = rawData.charCodeAt(i);
    return outputArray;
  }

  async function getRegistration() {
    const reg = await navigator.serviceWorker.register("/sw.js", {
      scope: "/",
    });
    await navigator.serviceWorker.ready;
    return reg;
  }

  async function refreshPushButtonState(btn, labelEl) {
    if (!btn || !labelEl) return;

    if (!pushSupported()) {
      btn.disabled = true;
      labelEl.textContent = (document.documentElement.lang === "en" ? "Not Supported Notifications" : "Notifiche non supportate");
      return;
    }

    const perm = Notification.permission;
    if (perm === "denied") {
      btn.disabled = true;
      labelEl.textContent = (document.documentElement.lang === "en" ? "Locked notifications" : "Notifiche bloccate");
      return;
    }

    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) {
      btn.disabled = false;
      labelEl.textContent = (document.documentElement.lang === "en" ? "Enable notifications" : "Attiva notifiche");
      return;
    }

    const sub = await reg.pushManager.getSubscription();
    btn.disabled = false;
    labelEl.textContent = sub ? (document.documentElement.lang === "en" ? "Active notifications" : "Notifiche attive") : (document.documentElement.lang === "en" ? "Enable notifications" : "Attiva notifiche");
  }

  async function enablePush() {
    if (!pushSupported()) {
      alert((document.documentElement.lang === "en" ? "This device/browser does not support push notifications." : "Questo dispositivo/browser non supporta le notifiche push."));
      return;
    }

    if (
      /iPhone|iPad|iPod/i.test(navigator.userAgent || "") &&
      !isStandalonePWA()
    ) {
      alert(
        (document.documentElement.lang === "en" ? "On iPhone: add the app to the Home screen and then activate the notifications from there." : "Su iPhone: aggiungi l’app alla schermata Home e poi attiva le notifiche da lì."),
      );
      return;
    }

    const perm = await Notification.requestPermission();
    if (perm !== "granted") {
      alert((document.documentElement.lang === "en" ? "Permission to notify not granted." : "Permesso notifiche non concesso."));
      return;
    }

    const reg = await getRegistration();
    const publicKey = await fetchVapidPublicKey();

    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });

    const { r } = await fetchJsonSafe("/push/subscribe", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      credentials: "include",
      body: JSON.stringify(sub),
    });

    if (!r.ok) {
      alert((document.documentElement.lang === "en" ? "I couldn't activate the notifications." : "Non sono riuscito ad attivare le notifiche. Riprova."));
      return;
    }

    try {
      const t = await fetch("/push/test", {
        method: "POST",
        credentials: "include",
      });
      if (t.ok) {
        alert((document.documentElement.lang === "en" ? "Active notifications I sent you a test notification." : "Notifiche attive ✅ Ti ho inviato una notifica di test."));
      } else {
        alert((document.documentElement.lang === "en" ? "Active notifications (test not available)." : "Notifiche attive ✅ (test non disponibile)."));
      }
    } catch (_) {
      alert((document.documentElement.lang === "en" ? "Active notifications (test not available)." : "Notifiche attive ✅ (test non disponibile)."));
    }
  }

  async function disablePush() {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return;

    const sub = await reg.pushManager.getSubscription();
    if (!sub) return;

    try {
      await fetch("/push/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ endpoint: sub.endpoint }),
      });
    } catch (_) {}

    await sub.unsubscribe();
  }

  function setupPushUI() {
    const btn = document.querySelector("[data-push-toggle]");
    const labelEl = document.querySelector("[data-push-label]");
    if (!btn || !labelEl) return;

    refreshPushButtonState(btn, labelEl).catch(() => {});

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        refreshPushButtonState(btn, labelEl).catch(() => {});
      }
    });

    btn.addEventListener("click", async () => {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = reg ? await reg.pushManager.getSubscription() : null;

        if (sub) {
          if (!confirm((document.documentElement.lang === "en" ? "Do you want to disable notifications on this phone?" : "Vuoi disattivare le notifiche su questo telefono?")))
            return;
          await disablePush();
        } else {
          await enablePush();
        }
      } catch (_) {
        alert((document.documentElement.lang === "en" ? "Notifications error. Try again." : "Errore notifiche. Riprova."));
      } finally {
        refreshPushButtonState(btn, labelEl).catch(() => {});
      }
    });
  }

  // =========================================================
  //  REALTIME (SSE): toast in-app + badge da incassare live
  // =========================================================

  function sseSupported() {
    return "EventSource" in window;
  }

  function ensureToastContainer() {
    let wrap = document.getElementById("cmc-toasts");
    if (wrap) return wrap;

    wrap = document.createElement("div");
    wrap.id = "cmc-toasts";
    wrap.style.position = "fixed";
    wrap.style.right = "12px";
    wrap.style.top = "12px";
    wrap.style.zIndex = "9999";
    wrap.style.display = "flex";
    wrap.style.flexDirection = "column";
    wrap.style.gap = "8px";
    document.body.appendChild(wrap);
    return wrap;
  }

  function showToast(toast) {
    if (!toast) return;
    const title = String(toast.title || "Studio Demo").trim();
    const body = String(toast.body || "").trim();
    const url = toast.url ? String(toast.url) : null;

    const wrap = ensureToastContainer();

    const el = document.createElement("div");
    el.setAttribute("role", "status");
    el.style.minWidth = "260px";
    el.style.maxWidth = "380px";
    el.style.padding = "10px 12px";
    el.style.borderRadius = "12px";
    el.style.boxShadow = "0 6px 18px rgba(0,0,0,0.18)";
    el.style.background = "#fff";
    el.style.color = "#111";
    el.style.border = "1px solid rgba(0,0,0,0.08)";
    el.style.cursor = url ? "pointer" : "default";

    const t = document.createElement("div");
    t.style.fontWeight = "700";
    t.style.marginBottom = body ? "4px" : "0";
    t.textContent = title;

    const b = document.createElement("div");
    b.style.fontSize = "14px";
    b.style.lineHeight = "1.3";
    b.textContent = body;

    el.appendChild(t);
    if (body) el.appendChild(b);

    if (url) {
      el.addEventListener("click", () => {
        window.location.href = url;
      });
    }

    wrap.prepend(el);

    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 250ms ease";
      setTimeout(() => el.remove(), 260);
    }, 5000);
  }

  function setText(el, txt) {
    if (!el) return;
    el.textContent = txt;
  }

  function updateDuePaymentsBadge(total) {
    const n = Number(total);
    if (!Number.isFinite(n)) return;

    // Prova una serie di selettori “robusti”
    const candidates = [
      "[data-due-payments-count]",
      "[data-due-payments-badge]",
      "#duePaymentsCount",
      ".due-payments-count",
      ".badge-due-payments",
      '.navbar-cmc a[href="/due-payments"] .badge',
      '.navbar a[href="/due-payments"] .badge',
      "[data-followups-count]",
      "[data-followups-badge]",
      "#followupsCount",
      '.navbar-cmc a[href="/followups"] .badge',
    ];

    let badge = null;
    for (const sel of candidates) {
      badge = document.querySelector(sel);
      if (badge) break;
    }
    if (!badge) return;

    setText(badge, String(n));

    // Se 0, nascondi (senza rompere layout)
    badge.style.display = n > 0 ? "" : "none";
  }

  function setupRealtime() {
    if (!sseSupported()) return;

    // Evita pagine auth
    if (path.startsWith("/login") || path.startsWith("/auth")) return;

    var lastDuePaymentsTotal = null;
    var retryCount = 0;
    var maxRetries = 8;
    var retryTimer = null;
    var connecting = false;

    function clearRetryTimer() {
      if (!retryTimer) return;
      clearTimeout(retryTimer);
      retryTimer = null;
    }

    function closeCurrentStream() {
      if (!window.__cmcRealtime) return;
      try {
        window.__cmcRealtime.close();
      } catch (_) {}
      window.__cmcRealtime = null;
    }

    function scheduleReconnect() {
      if (retryCount >= maxRetries) return;
      // Exponential backoff: 2s, 4s, 8s, 16s, 32s... capped at 60s
      var delay = Math.min(2000 * Math.pow(2, retryCount), 60000);
      retryCount++;
      clearRetryTimer();
      retryTimer = setTimeout(connect, delay);
    }

    function connect() {
      if (connecting) return;
      if (window.__cmcRealtime && window.__cmcRealtime.readyState !== 2) return;

      clearRetryTimer();
      connecting = true;
      closeCurrentStream();

      var es = new EventSource("/realtime/stream");
      window.__cmcRealtime = es;

      es.onopen = function() {
        retryCount = 0;
        connecting = false;
      };

      es.addEventListener("hello", function() {
        retryCount = 0; // reset on successful connect
        connecting = false;
      });

      es.addEventListener("toast", function(ev) {
        try {
          var data = JSON.parse(ev.data || "{}");
          showToast(data);
        } catch (_) {}
      });

      function handleDuePaymentsEvent(ev) {
        var data = null;
        try {
          data = JSON.parse(ev.data || "{}");
        } catch (_) {
          return;
        }

        if (data && typeof data.total === "number") {
          updateDuePaymentsBadge(data.total);

          var changed =
            lastDuePaymentsTotal === null
              ? false
              : data.total !== lastDuePaymentsTotal;
          lastDuePaymentsTotal = data.total;

          // toast solo se il server lo marca come "notify"
          if (
            data.notify &&
            changed &&
            !path.startsWith("/due-payments") &&
            !path.startsWith("/followups")
          ) {
            showToast({
              title: "Studio Demo",
              body: data.body || ("Da incassare: " + data.total),
              url: data.url || "/due-payments",
            });
          }
        }
      }

      es.addEventListener("duePayments", handleDuePaymentsEvent);
      es.addEventListener("followups", handleDuePaymentsEvent);

      es.onerror = function() {
        connecting = false;
        if (window.__cmcRealtime === es) {
          closeCurrentStream();
          scheduleReconnect();
        }
      };
    }

    function startRealtimeStream() {
      connect();

      // Cleanup on page unload
      window.addEventListener("pagehide", function() {
        clearRetryTimer();
        connecting = false;
        closeCurrentStream();
      });

      window.addEventListener('pageshow', function(event) {
        if (event.persisted) { retryCount = 0; connect(); }
      });

      // Reconnect when tab becomes visible again
      document.addEventListener("visibilitychange", function() {
        if (document.visibilityState !== "visible") return;
        if (window.__cmcRealtime && window.__cmcRealtime.readyState !== 2) return;
        retryCount = 0;
        connect();
      });
    }

    fetch("/realtime/status", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    })
      .then(function(resp) {
        if (!resp.ok) return { enabled: true };
        return resp.json().catch(function() {
          return { enabled: true };
        });
      })
      .then(function(info) {
        if (info && info.enabled === false) return;
        startRealtimeStream();
      })
      .catch(function() {
        // Fallback: se il check fallisce, prova comunque il realtime.
        startRealtimeStream();
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      setupPushUI();
      setupRealtime();
    });
  } else {
    setupPushUI();
    setupRealtime();
  }
})();
