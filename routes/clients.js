const express = require("express");
const dayjs = require("dayjs");
const multer = require("multer");
const { parse } = require("csv-parse/sync");

const {
  readDb,
  writeDb,
  nextId,
  getReceiptsByClientId,
  getReceiptUploadActivityByClientId,
  getReceiptUploadActivityByClientIds,
  getPaymentsByClientId,
  getEnrollmentsByClientId,
  getFullClientById,
  exec,
  autoExpireClientsSql,
  getClientsList: getClientsListSql,
  getClientsCount,
  deleteClientById,
  updateClientFields,
  insertClientRenewal,
  insertClient,
  getClientRenewalsByClientId,
  promotions,
} = require("../src/store");
const { sendToMany } = require("../src/pushService");
const { broadcastToUserIds } = require("../src/realtimeHub");
const {
  statusBadge,
  serviceLabel,
  instructorLabel,
  todayISO,
  telHref,
  whatsappHref,
  receiptLinkActivityLabel,
  receiptLinkActivityBadgeClass,
  normalizePhone,
  safeEnum,
} = require("../src/helpers");
const {
  sumPaymentsByService,
  addServiceBreakdownToPayments,
  deriveClientServiceSummary,
  SERVICE_GROUPS,
  PILATES_SUBTYPES,
} = require("../src/paymentServiceSplit");
const {
  ACTIVE_INSTRUCTOR_KEYS,
  ALL_INSTRUCTOR_KEYS,
  COUNSELING_INSTRUCTOR,
} = require("../src/instructors");
const {
  GAP_POLICY_VALUES,
  renewalsV2Enabled,
  defaultMonthlyEndDate,
  normalizeGapPolicy,
  buildManualRenewal,
  toClientPatch,
} = require("../src/renewals");
const {
  DEFAULT_TIMEZONE,
  getCustomerStatus,
  shouldShowRenewButton,
  isoDateInTimeZone,
} = require("../src/customerStatus");
const { asyncHandler } = require("../src/middleware");
const {
  buildSharedReceiptUploadUrl,
} = require("../src/sharedReceiptUploadService");

const router = express.Router();
const CLIENT_STATUS_VALUES = ["trial", "active", "expired", "suspended"];
const CLIENT_SERVICE_VALUES = ["counseling", "matwork", "reformer", "prepost"];
// Tutte le insegnanti note (comprese quelle storiche già salvate sui clienti).
const CLIENT_INSTRUCTOR_VALUES = ALL_INSTRUCTOR_KEYS;
const CLIENT_PLAN_KIND_VALUES = ["monthly", "package"];
const CLIENT_TRIAL_TYPE_VALUES = ["free", "paid", "none"];
const RENEWAL_MODE_VALUES = ["one_month", "custom"];
const RECEIPT_LINK_ACTIVITY_FILTER_VALUES = [
  "all",
  "never_used",
  "opened",
  "upload_started",
  "uploaded",
];

function isValidISODate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || "").trim());
}

function safeGapPolicy(v) {
  return normalizeGapPolicy(v);
}

function normalizeReceiptLinkActivityFilter(value) {
  const raw = String(value || "").trim();
  return RECEIPT_LINK_ACTIVITY_FILTER_VALUES.includes(raw) ? raw : "all";
}

function safeSessionReturnTo(v) {
  const s = String(v || "").trim();
  if (/^\/sessions\/\d+$/.test(s)) return s;
  return null;
}

function addQuery(path, params) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    .map(
      ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
    )
    .join("&");
  if (!qs) return path;
  return path.includes("?") ? `${path}&${qs}` : `${path}?${qs}`;
}

function userCanSeeMoney(req) {
  const u = req.session && req.session.user ? req.session.user : null;
  return !!u && String(u.role) === "admin";
}

function matchesDerivedServiceFilter(summary, serviceFilter) {
  if (serviceFilter === "all") return true;
  if (!summary || !summary.group) return false;

  if (serviceFilter === "prepost") return summary.group === SERVICE_GROUPS.PREPOST;
  if (serviceFilter === "counseling") {
    return summary.group === SERVICE_GROUPS.COUNSELING;
  }
  if (serviceFilter === "matwork") {
    return (
      summary.group === SERVICE_GROUPS.PILATES &&
      summary.pilatesSubtype === PILATES_SUBTYPES.MATWORK
    );
  }
  if (serviceFilter === "reformer") {
    return (
      summary.group === SERVICE_GROUPS.PILATES &&
      summary.pilatesSubtype === PILATES_SUBTYPES.REFORMER
    );
  }
  if (serviceFilter === "combo") {
    return (
      summary.group === SERVICE_GROUPS.PILATES &&
      summary.pilatesSubtype === PILATES_SUBTYPES.BOTH
    );
  }
  return false;
}

// ----------------- PUSH (real-time) -----------------

function staffUserIds(db) {
  const users = Array.isArray(db.users) ? db.users : [];
  return users
    .filter((u) => ["admin", "staff"].includes(String(u.role || "staff")))
    .map((u) => Number(u.id))
    .filter((n) => Number.isFinite(n));
}

function adminUserIds(db) {
  const users = Array.isArray(db.users) ? db.users : [];
  return users
    .filter((u) => String(u.role) === "admin")
    .map((u) => Number(u.id))
    .filter((n) => Number.isFinite(n));
}

function subsForUserIds(db, userIds) {
  const set = new Set((userIds || []).map((x) => Number(x)));
  return (db.pushSubscriptions || []).filter((s) => set.has(Number(s.userId)));
}

function pushNow(db, userIds, payload) {
  try {
    const subs = subsForUserIds(db, userIds);
    if (!subs.length) return;
    void sendToMany(subs, payload).catch((e) =>
      console.error("[push] clients:", e),
    );
  } catch (e) {
    console.error("[push] clients:", e);
  }
}

// Realtime in-app (SSE): toast e micro-update UI
function realtimeNow(db, userIds, payload) {
  try {
    broadcastToUserIds(userIds, "toast", payload);
  } catch (e) {
    console.error("[realtime] clients:", e);
  }
}

function statusLabel(st) {
  return (
    {
      trial: "Prova",
      active: "Attivo",
      expired: "Scaduto",
      suspended: "Sospeso",
    }[st] ||
    st ||
    "—"
  );
}

function decorateReceiptLinkActivity(activity) {
  const base =
    activity && typeof activity === "object"
      ? { ...activity }
      : { stage: "never_used", linkStatus: "missing", receiptCount: 0 };
  const stage = String(base.stage || "never_used");
  const linkStatus = String(base.linkStatus || "missing");
  return {
    ...base,
    stage,
    badgeLabel: receiptLinkActivityLabel(stage),
    badgeClass: receiptLinkActivityBadgeClass(stage),
    isNeverUsed: stage === "never_used",
    isOpened: stage === "opened",
    isUploadStarted: stage === "upload_started",
    isUploaded: stage === "uploaded",
    linkStatusLabel:
      linkStatus === "active"
        ? "Attivo"
        : linkStatus === "disabled"
          ? "Disattivato"
          : "Non creato",
    linkStatusBadgeClass:
      linkStatus === "active"
        ? "text-bg-success"
        : linkStatus === "disabled"
          ? "text-bg-danger"
          : "text-bg-secondary",
  };
}

function matchesReceiptLinkActivityFilter(activity, filterValue) {
  const safeFilter = normalizeReceiptLinkActivityFilter(filterValue);
  if (safeFilter === "all") return true;
  const stage = String((activity && activity.stage) || "never_used");
  return stage === safeFilter;
}

function ensureArrays(db) {
  db.users = Array.isArray(db.users) ? db.users : [];
  db.clients = Array.isArray(db.clients) ? db.clients : [];
  db.sessions = Array.isArray(db.sessions) ? db.sessions : [];
  db.enrollments = Array.isArray(db.enrollments) ? db.enrollments : [];
  db.payments = Array.isArray(db.payments) ? db.payments : [];
  db.clientRenewals = Array.isArray(db.clientRenewals) ? db.clientRenewals : [];
  db.paymentReceipts = Array.isArray(db.paymentReceipts)
    ? db.paymentReceipts
    : [];
  db.googleCalendarAuth = Array.isArray(db.googleCalendarAuth)
    ? db.googleCalendarAuth
    : [];
  return db;
}

// ----------------- CSV IMPORT -----------------

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

function normalizeHeader(h) {
  return String(h || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}

function pick(row, names, fallback = "") {
  for (const n of names) {
    const v = row[n];
    if (v !== undefined && v !== null && String(v).trim() !== "")
      return String(v).trim();
  }
  return fallback;
}

function hasAnyValue(row, names) {
  for (const n of names) {
    const v = row[n];
    if (v !== undefined && v !== null && String(v).trim() !== "") return true;
  }
  return false;
}

function parseISOorITDate(v) {
  const s = String(v || "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
    const [dd, mm, yyyy] = s.split("/");
    return `${yyyy}-${mm}-${dd}`;
  }
  return "";
}

function toInt(v, fallback = 0) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function mapService(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  if (["counseling", "counselling", "consulenza"].includes(s))
    return "counseling";
  if (["reformer", "pilates_reformer", "pilates reformer"].includes(s))
    return "reformer";
  if (
    [
      "matwork",
      "mat_work",
      "pilates_matwork",
      "pilates matwork",
      "mat",
    ].includes(s)
  )
    return "matwork";
  if (["counseling", "matwork", "reformer", "prepost"].includes(s)) return s;
  return "";
}

function mapInstructor(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  const aliases = { aur: "aurora", dia: "diana", liv: "livia" };
  const key = aliases[s] || s;
  return ALL_INSTRUCTOR_KEYS.includes(key) ? key : "";
}

function mapStatus(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  if (["trial", "prova", "in_prova"].includes(s)) return "trial";
  if (["active", "attivo", "attiva"].includes(s)) return "active";
  if (["expired", "scaduto", "scaduta"].includes(s)) return "expired";
  if (["suspended", "sospeso", "sospesa"].includes(s)) return "suspended";
  if (["trial", "active", "expired", "suspended"].includes(s)) return s;
  return "";
}

function mapPlanKind(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  if (["monthly", "mensile"].includes(s)) return "monthly";
  if (["package", "pacchetto"].includes(s)) return "package";
  if (["monthly", "package"].includes(s)) return s;
  return "";
}

function detectDelimiter(text) {
  const firstLine = String(text || "").split(/\r?\n/)[0] || "";
  const semi = (firstLine.match(/;/g) || []).length;
  const comma = (firstLine.match(/,/g) || []).length;
  return semi > comma ? ";" : ",";
}

router.get(
  "/clients/import-template",
  asyncHandler(async (req, res) => {
    const csv = [
      "fullName,phone,email,status,trialType,service,instructor,planKind,startDate,endDate,packageTotal,packageRemaining,weeklyFrequency,notes",
      'Mario Rossi,+39333111222,cliente-demo@example.test,trial,free,matwork,aurora,monthly,2026-01-01,2026-02-01,0,0,1,"Preferisce lunedì"',
    ].join("\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="clienti-template.csv"',
    );
    return res.send("\uFEFF" + csv);
  }),
);

function handleUpload(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (err) {
      const msg =
        err.code === "LIMIT_FILE_SIZE"
          ? "File troppo grande (max 2 MB)."
          : "Errore nel caricamento del file.";
      return res.redirect(
        addQuery("/clients", {
          imported: 0,
          skipped: 0,
          errors: 1,
          err1: msg,
        }),
      );
    }
    next();
  });
}

router.post(
  "/clients/import",
  handleUpload,
  asyncHandler(async (req, res) => {
    const db = ensureArrays(await readDb());

    if (!req.file || !req.file.buffer) {
      return res.redirect(
        addQuery("/clients", {
          imported: 0,
          skipped: 0,
          errors: 1,
          err1: "Nessun file selezionato.",
        }),
      );
    }

    // Try UTF-8, fall back to Latin-1 if replacement chars detected
    let raw = req.file.buffer.toString("utf8");
    if (raw.includes("\uFFFD")) {
      raw = req.file.buffer.toString("latin1");
    }
    const delimiter = detectDelimiter(raw);

    let records = [];
    try {
      records = parse(raw, {
        columns: (h) => h.map(normalizeHeader),
        skip_empty_lines: true,
        delimiter,
        bom: true,
        trim: true,
      });
    } catch (e) {
      const detail = e && e.message ? String(e.message).slice(0, 120) : "";
      console.error("[csv-import] Parse error:", e);
      return res.redirect(
        addQuery("/clients", {
          imported: 0,
          skipped: 0,
          errors: 1,
          err1: `CSV non valido: ${detail || "controlla separatore e intestazioni"}.`,
        }),
      );
    }

    const updateMode = safeEnum(req.body.updateMode, ["merge", "replace"], "replace");
    const existingByPhone = new Map(
      (db.clients || [])
        .map((c) => [normalizePhone(c.phone || ""), c])
        .filter(([p]) => !!p),
    );
    const seenPhonesInFile = new Set();

    let created = 0;
    let updated = 0;
    let skipped = 0;
    let errors = 0;
    let err1 = "";

    const now = new Date().toISOString();
    const today = todayISO();

    for (let i = 0; i < records.length; i++) {
      const row = records[i] || {};

      const fullName =
        pick(
          row,
          ["fullname", "full_name", "nome_e_cognome", "nominativo"],
          "",
        ) ||
        [
          pick(row, ["first_name", "firstname", "nome"], ""),
          pick(row, ["last_name", "lastname", "cognome"], ""),
        ]
          .filter(Boolean)
          .join(" ")
          .trim();

      const phoneRaw = pick(
        row,
        ["phone", "telefono", "cellulare", "mobile"],
        "",
      );
      const phone = normalizePhone(phoneRaw);

      const email = pick(row, ["email", "mail"], "");
      const hasStatus = hasAnyValue(row, ["status", "stato"]);
      const status = mapStatus(pick(row, ["status", "stato"], "")) || "trial";
      const hasEmail = hasAnyValue(row, ["email", "mail"]);
      const trialType = String(
        pick(row, ["trialtype", "trial_type", "tipo_prova"], "") || "",
      )
        .trim()
        .toLowerCase();
      const hasTrialType = hasAnyValue(row, ["trialtype", "trial_type", "tipo_prova"]);
      const service =
        mapService(pick(row, ["service", "servizio"], "")) || "matwork";
      const hasService = hasAnyValue(row, ["service", "servizio"]);
      let instructor =
        mapInstructor(pick(row, ["instructor", "insegnante"], "")) ||
        "aurora";
      const hasInstructor = hasAnyValue(row, ["instructor", "insegnante"]);
      const planKind =
        mapPlanKind(pick(row, ["plankind", "plan_kind", "piano"], "")) ||
        "monthly";
      const hasPlanKind = hasAnyValue(row, ["plankind", "plan_kind", "piano"]);

      const startDate =
        parseISOorITDate(
          pick(row, ["startdate", "start_date", "inizio"], ""),
        ) || today;
      const hasStartDate = hasAnyValue(row, ["startdate", "start_date", "inizio"]);
      const endDate =
        parseISOorITDate(pick(row, ["enddate", "end_date", "fine"], "")) ||
        defaultMonthlyEndDate(startDate);
      const hasEndDate = hasAnyValue(row, ["enddate", "end_date", "fine"]);

      const packageTotal = toInt(
        pick(row, ["packagetotal", "package_total", "pacchetto_totale"], ""),
        0,
      );
      const hasPackageTotal = hasAnyValue(row, [
        "packagetotal",
        "package_total",
        "pacchetto_totale",
      ]);
      const packageRemaining = toInt(
        pick(
          row,
          ["packageremaining", "package_remaining", "pacchetto_rimanente"],
          "",
        ),
        0,
      );
      const hasPackageRemaining = hasAnyValue(row, [
        "packageremaining",
        "package_remaining",
        "pacchetto_rimanente",
      ]);
      const weeklyFrequency = toInt(
        pick(
          row,
          ["weeklyfrequency", "weekly_frequency", "frequenza_settimanale"],
          "",
        ),
        1,
      );
      const hasWeeklyFrequency = hasAnyValue(row, [
        "weeklyfrequency",
        "weekly_frequency",
        "frequenza_settimanale",
      ]);

      const notes = pick(row, ["notes", "note"], "");
      const hasNotes = hasAnyValue(row, ["notes", "note"]);

      if (!fullName || !phone) {
        errors++;
        if (!err1) err1 = `Riga ${i + 2}: Nome e telefono sono obbligatori.`;
        continue;
      }

      if (seenPhonesInFile.has(phone)) {
        skipped++;
        continue;
      }
      seenPhonesInFile.add(phone);

      if (service === "counseling") instructor = "aurora";

      const normalized = {
        fullName: fullName.trim(),
        phone,
        email: String(email || "").trim(),
        status,
        trialType:
          status === "trial"
            ? trialType && trialType !== "none"
              ? trialType
              : "free"
            : "none",
        service,
        instructor,
        planKind,
        startDate,
        endDate,
        packageTotal: planKind === "package" ? Number(packageTotal || 0) : 0,
        packageRemaining:
          planKind === "package" ? Number(packageRemaining || 0) : 0,
        weeklyFrequency: Number(weeklyFrequency || 1),
        notes: String(notes || "").trim(),
      };

      const existing = existingByPhone.get(phone) || null;
      if (existing) {
        if (updateMode === "replace") {
          Object.assign(existing, normalized);
        } else {
          existing.fullName = normalized.fullName;
          existing.phone = normalized.phone;
          if (hasEmail) existing.email = normalized.email;
          if (hasStatus) existing.status = normalized.status;
          if (hasTrialType && existing.status === "trial") {
            existing.trialType = normalized.trialType;
          }
          if (hasService) existing.service = normalized.service;
          if (hasInstructor) existing.instructor = normalized.instructor;
          if (hasPlanKind) existing.planKind = normalized.planKind;
          if (hasStartDate) existing.startDate = normalized.startDate;
          if (hasEndDate) existing.endDate = normalized.endDate;
          if (hasWeeklyFrequency) {
            existing.weeklyFrequency = normalized.weeklyFrequency;
          }
          if (hasNotes) existing.notes = normalized.notes;

          if (existing.planKind === "package") {
            if (hasPackageTotal) existing.packageTotal = normalized.packageTotal;
            if (hasPackageRemaining) {
              existing.packageRemaining = normalized.packageRemaining;
            }
          }
        }

        if (existing.status === "trial") {
          if (!existing.trialType || existing.trialType === "none") {
            existing.trialType = "free";
          }
        } else {
          existing.trialType = "none";
        }

        if (existing.service === "counseling") existing.instructor = "aurora";
        if (existing.planKind !== "package") {
          existing.packageTotal = 0;
          existing.packageRemaining = 0;
        }

        existing.updatedAt = now;
        updated++;
        continue;
      }

      const id = nextId(db, "clients");
      db.clients.push({
        id,
        ...normalized,
        lastContactedAt: null,
        snoozedUntil: null,
        nextFollowupDate: "",
        createdAt: now,
        updatedAt: now,
      });
      existingByPhone.set(phone, db.clients[db.clients.length - 1]);
      created++;
    }

    await writeDb(db);

    if (created > 0 || updated > 0) {
      const parts = [];
      if (created) parts.push(`${created} nuovi`);
      if (updated) parts.push(`${updated} aggiornati`);
      const payload = {
        title: "Studio Demo",
        body: `Import clienti: ${parts.join(" | ")}.`,
        url: "/clients",
      };

      pushNow(db, staffUserIds(db), {
        ...payload,
        tag: "cmc-clients-import",
      });

      realtimeNow(db, staffUserIds(db), payload);
    }

    return res.redirect(
      addQuery("/clients", {
        created,
        updated,
        skipped,
        errors,
        mode: updateMode,
        err1: err1 ? err1.slice(0, 160) : "",
      }),
    );
  }),
);

// ----------------- LISTA -----------------

function buildImportFlash(query) {
  const hasAny =
    Object.prototype.hasOwnProperty.call(query, "created") ||
    Object.prototype.hasOwnProperty.call(query, "updated") ||
    Object.prototype.hasOwnProperty.call(query, "imported") ||
    Object.prototype.hasOwnProperty.call(query, "skipped") ||
    Object.prototype.hasOwnProperty.call(query, "errors");

  if (!hasAny) return null;

  const created = Number(query.created || query.imported || 0);
  const updated = Number(query.updated || 0);
  const skipped = Number(query.skipped || 0);
  const errors = Number(query.errors || 0);
  const mode = safeEnum(query.mode, ["merge", "replace"], "replace");
  const err1 = String(query.err1 || "").trim();

  const type = errors > 0 ? "warning" : "success";
  const parts = [];
  parts.push(`Import completato: ${created} nuovi`);
  parts.push(`${updated} aggiornati`);
  parts.push(`${skipped} saltati`);
  parts.push(`${errors} errori`);
  parts.push(`Modalita: ${mode === "merge" ? "merge" : "replace"}`);

  return {
    type,
    text: parts.join(" · ") + (err1 ? `\nPrimo errore: ${err1}` : ""),
  };
}

router.get(
  "/clients",
  asyncHandler(async (req, res) => {
    const listTimeZone = DEFAULT_TIMEZONE;
    const today = isoDateInTimeZone(new Date(), listTimeZone) || todayISO();

    // Direct SQL auto-expire without loading all clients in memory.
    await autoExpireClientsSql(today);

    const q = String(req.query.q || "")
      .trim()
      .toLowerCase();
    const statusFilter = safeEnum(
      req.query.status,
      ["all", "trial", "active", "expiring", "expired", "suspended"],
      "all",
    );
    const serviceFilter = safeEnum(
      req.query.service,
      ["all", "counseling", "matwork", "reformer", "prepost", "combo"],
      "all",
    );
    const renewalFilter = safeEnum(req.query.renewal, ["all", "today"], "all");
    const canSortByPrice = userCanSeeMoney(req);
    const receiptLinkActivityFilter = canSortByPrice
      ? normalizeReceiptLinkActivityFilter(req.query.receiptLinkActivity)
      : "all";
    const allowedSorts = [
      "name_asc",
      "name_desc",
      "service_asc",
      "service_desc",
      "end_asc",
      "end_desc",
      "updated_desc",
    ];
    if (canSortByPrice) {
      allowedSorts.push("price_desc", "price_asc");
    }
    const sort = safeEnum(req.query.sort, allowedSorts, "name_asc");

    async function attachDerivedSummary(clientRows) {
      const list = Array.isArray(clientRows) ? clientRows : [];
      const clientIds = list
        .map((c) => Number(c.id))
        .filter((id) => Number.isFinite(id) && id > 0);
      const paymentsByClient = new Map();

      if (clientIds.length) {
        const placeholders = clientIds.map(() => "?").join(", ");
        const payRows = await exec(
          `SELECT id, clientId, date, amountCents, method, service, instructor, notes, priceItemKey, priceItemLabel
           FROM payments
           WHERE clientId IN (${placeholders})
           ORDER BY date DESC, id DESC`,
          clientIds,
        );

        for (const row of payRows.rows || []) {
          const clientId = Number(row.clientId);
          if (!Number.isFinite(clientId) || clientId <= 0) continue;
          if (!paymentsByClient.has(clientId)) paymentsByClient.set(clientId, []);
          paymentsByClient.get(clientId).push({
            id: Number(row.id),
            clientId,
            date: String(row.date || ""),
            amountCents: Number(row.amountCents || 0),
            method: String(row.method || ""),
            service: String(row.service || ""),
            instructor: String(row.instructor || ""),
            notes: String(row.notes || ""),
            priceItemKey: row.priceItemKey ? String(row.priceItemKey) : null,
            priceItemLabel: row.priceItemLabel ? String(row.priceItemLabel) : null,
          });
        }
      }

      return list.map((client) => {
        const summary = deriveClientServiceSummary(
          paymentsByClient.get(Number(client.id)) || [],
          client,
        );
        const customerStatus = getCustomerStatus(client, {
          todayISO: today,
          timeZone: listTimeZone,
        });
        const showRenewButton = shouldShowRenewButton(client, {
          statusInfo: customerStatus,
        });
        const normalizedEndDate = String(customerStatus.endDate || "");
        const isMonthly = String(client.planKind || "") === "monthly";

        return {
          ...client,
          computedStatus: customerStatus.status,
          computedStatusDetail: customerStatus.detailStatus,
          normalizedEndDate,
          derivedServiceSummary: summary,
          derivedServiceText: summary.serviceText,
          derivedPilatesSubtypeText: summary.pilatesSubtypeText,
          derivedWeeklyFrequency: summary.weeklyFrequency,
          derivedWeeklyFrequencyText: summary.weeklyFrequencyText,
          renewalSuggested: showRenewButton,
          renewalDueToday: isMonthly && !!normalizedEndDate && normalizedEndDate === today,
          showRenewButton,
        };
      });
    }

    const pageSize = 50;
    const pageInput = Number.parseInt(String(req.query.page || "1"), 10);
    let page = Number.isFinite(pageInput) && pageInput > 0 ? pageInput : 1;
    let totalClients = 0;
    let totalPages = 1;
    let clientsWithDerived = [];

    const requiresDerivedStatusFilter = ["active", "expiring", "expired"].includes(
      statusFilter,
    );
    const requiresReceiptLinkActivityFilter =
      canSortByPrice && receiptLinkActivityFilter !== "all";
    const requiresPostFilter =
      requiresDerivedStatusFilter ||
      serviceFilter !== "all" ||
      renewalFilter !== "all" ||
      requiresReceiptLinkActivityFilter;

    if (!requiresPostFilter) {
      totalClients = await getClientsCount({
        q: q || undefined,
        status: statusFilter,
        service: "all",
      });
      totalPages = Math.max(1, Math.ceil(totalClients / pageSize));
      if (page > totalPages) page = totalPages;
      const offset = (page - 1) * pageSize;
      const clientsPage = await getClientsListSql({
        q: q || undefined,
        status: statusFilter,
        service: "all",
        sort,
        limit: pageSize,
        offset,
      });
      clientsWithDerived = await attachDerivedSummary(clientsPage);
    } else {
      const sqlStatusForPostFilter = requiresDerivedStatusFilter
        ? "all"
        : statusFilter;
      const allClients = await getClientsListSql({
        q: q || undefined,
        status: sqlStatusForPostFilter,
        service: "all",
        sort,
      });
      const allWithDerived = await attachDerivedSummary(allClients);
      let allWithFiltersData = allWithDerived;
      if (requiresReceiptLinkActivityFilter) {
        const activityByClientId = await getReceiptUploadActivityByClientIds(
          allWithDerived.map((client) => client && client.id),
        );
        allWithFiltersData = allWithDerived.map((client) => ({
          ...client,
          receiptLinkActivity: decorateReceiptLinkActivity(
            activityByClientId.get(Number(client.id)) || null,
          ),
        }));
      }
      const filtered = allWithFiltersData.filter((client) => {
        if (
          statusFilter !== "all" &&
          String(client.computedStatus || "") !== statusFilter
        ) {
          return false;
        }
        if (
          serviceFilter !== "all" &&
          !matchesDerivedServiceFilter(client.derivedServiceSummary, serviceFilter)
        ) {
          return false;
        }
        if (renewalFilter === "today" && !client.renewalDueToday) {
          return false;
        }
        if (
          requiresReceiptLinkActivityFilter &&
          !matchesReceiptLinkActivityFilter(
            client.receiptLinkActivity,
            receiptLinkActivityFilter,
          )
        ) {
          return false;
        }
        return true;
      });

      totalClients = filtered.length;
      totalPages = Math.max(1, Math.ceil(totalClients / pageSize));
      if (page > totalPages) page = totalPages;
      const offset = (page - 1) * pageSize;
      clientsWithDerived = filtered.slice(offset, offset + pageSize);
    }

    if (canSortByPrice) {
      const activityByClientId = await getReceiptUploadActivityByClientIds(
        clientsWithDerived.map((client) => client && client.id),
      );
      clientsWithDerived = clientsWithDerived.map((client) => ({
        ...client,
        receiptLinkActivity: decorateReceiptLinkActivity(
          activityByClientId.get(Number(client.id)) || null,
        ),
      }));
    }

    const importFlash = buildImportFlash(req.query);
    const sharedReceiptUploadUrl = canSortByPrice
      ? await buildSharedReceiptUploadUrl(req)
      : "";

    res.render("clients/index", {
      title: "Clienti",
      clients: clientsWithDerived,
      q,
      statusFilter,
      serviceFilter,
      renewalFilter,
      receiptLinkActivityFilter,
      sort,
      canSortByPrice,
      sharedReceiptUploadUrl,
      importFlash,
      statusBadge,
      serviceLabel,
      instructorLabel,
      whatsappHref,
      pagination: {
        page,
        pageSize,
        totalClients,
        totalPages,
        hasPrev: page > 1,
        hasNext: page < totalPages,
      },
    });
  }),
);

function safeClientsReturnTo(v) {
  const s = String(v || "").trim();
  if (/^\/clients(\?.*)?$/.test(s)) return s;
  return "/clients";
}

function parseClientIds(v) {
  const raw = Array.isArray(v) ? v : [v];
  const values = raw
    .flatMap((x) => String(x || "").split(","))
    .map((x) => Number(String(x).trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  return Array.from(new Set(values));
}

router.post(
  "/clients/bulk",
  asyncHandler(async (req, res) => {
    const db = ensureArrays(await readDb());
    const returnTo = safeClientsReturnTo(req.body.returnTo);

    const action = safeEnum(
      req.body.bulkAction,
      ["delete", "set_status", "set_service", "set_instructor", "set_end_date"],
      "",
    );
    const ids = parseClientIds(req.body.clientIds);

    if (!action || !ids.length) {
      if (req.flash) req.flash("error", "Seleziona almeno un cliente e un'azione.");
      return res.redirect(returnTo);
    }

    const set = new Set(ids);
    const selected = (db.clients || []).filter((c) => set.has(Number(c.id)));
    if (!selected.length) {
      if (req.flash) req.flash("error", "Nessun cliente valido selezionato.");
      return res.redirect(returnTo);
    }

    const now = new Date().toISOString();
    let affected = 0;
    let blocked = 0;
    let message = "";

    if (action === "delete") {
      const before = (db.clients || []).length;
      db.clients = (db.clients || []).filter((c) => !set.has(Number(c.id)));
      db.payments = (db.payments || []).filter((p) => !set.has(Number(p.clientId)));
      db.enrollments = (db.enrollments || []).filter(
        (e) => !set.has(Number(e.clientId)),
      );
      db.paymentReceipts = (db.paymentReceipts || []).filter(
        (r) => !set.has(Number(r.clientId)),
      );
      affected = before - db.clients.length;
      message = `${affected} clienti eliminati con dati collegati.`;
    }

    if (action === "set_status") {
      const newStatus = safeEnum(
        req.body.bulkStatus,
        ["trial", "active", "expired", "suspended"],
        "",
      );
      if (!newStatus) {
        if (req.flash) req.flash("error", "Stato non valido per l'azione di massa.");
        return res.redirect(returnTo);
      }

      for (const c of selected) {
        if (String(c.status) === newStatus) continue;
        c.status = newStatus;
        if (newStatus !== "trial") c.trialType = "none";
        if (newStatus === "trial" && (!c.trialType || c.trialType === "none")) {
          c.trialType = "free";
        }
        c.updatedAt = now;
        affected++;
      }
      message = `Stato aggiornato per ${affected} clienti: ${statusLabel(newStatus)}.`;
    }

    if (action === "set_service") {
      const newService = safeEnum(
        req.body.bulkService,
        ["counseling", "matwork", "reformer", "prepost"],
        "",
      );
      if (!newService) {
        if (req.flash) req.flash("error", "Servizio non valido per l'azione di massa.");
        return res.redirect(returnTo);
      }

      for (const c of selected) {
        const beforeService = String(c.service || "");
        const beforeInstructor = String(c.instructor || "");
        c.service = newService;
        if (newService === "counseling") c.instructor = "aurora";
        if (
          beforeService !== c.service ||
          beforeInstructor !== String(c.instructor || "")
        ) {
          c.updatedAt = now;
          affected++;
        }
      }
      message = `Servizio aggiornato per ${affected} clienti.`;
    }

    if (action === "set_instructor") {
      const newInstructor = safeEnum(
        req.body.bulkInstructor,
        ACTIVE_INSTRUCTOR_KEYS,
        "",
      );
      if (!newInstructor) {
        if (req.flash) req.flash("error", "Insegnante non valido per l'azione di massa.");
        return res.redirect(returnTo);
      }

      for (const c of selected) {
        if (String(c.service) === "counseling" && newInstructor !== COUNSELING_INSTRUCTOR) {
          blocked++;
          continue;
        }
        if (String(c.instructor || "") === newInstructor) continue;
        c.instructor = newInstructor;
        c.updatedAt = now;
        affected++;
      }
      message =
        blocked > 0
          ? `Insegnante aggiornato per ${affected} clienti (${blocked} counseling non modificati).`
          : `Insegnante aggiornato per ${affected} clienti.`;
    }

    if (action === "set_end_date") {
      const newEndDate = String(req.body.bulkEndDate || "").trim();
      if (!newEndDate || !isValidISODate(newEndDate)) {
        if (req.flash)
          req.flash("error", "Data di scadenza non valida per l'azione di massa.");
        return res.redirect(returnTo);
      }

      for (const c of selected) {
        const clientStartDate = String(c.startDate || "").trim();
        if (
          clientStartDate &&
          isValidISODate(clientStartDate) &&
          newEndDate < clientStartDate
        ) {
          blocked++;
          continue;
        }
        if (String(c.endDate || "") === newEndDate) continue;
        c.endDate = newEndDate;
        c.updatedAt = now;
        affected++;
      }
      message =
        blocked > 0
          ? `Scadenza aggiornata per ${affected} clienti (${blocked} esclusi: data precedente all'inizio). Nuova fine ${newEndDate}.`
          : `Scadenza aggiornata per ${affected} clienti. Nuova fine ${newEndDate}.`;
    }

    if (affected <= 0) {
      if (action === "set_end_date" && blocked > 0) {
        if (req.flash) {
          req.flash(
            "error",
            `Nessuna scadenza aggiornata: ${blocked} clienti hanno una data di inizio successiva a quella selezionata.`,
          );
        }
        return res.redirect(returnTo);
      }
      if (req.flash) req.flash("error", "Nessuna modifica da applicare.");
      return res.redirect(returnTo);
    }

    await writeDb(db);

    const payload = {
      title: "Studio Demo",
      body: message,
      url: "/clients",
    };

    if (action === "delete") {
      pushNow(db, adminUserIds(db), { ...payload, tag: "cmc-client-bulk-delete" });
      realtimeNow(db, adminUserIds(db), payload);
    } else {
      pushNow(db, staffUserIds(db), { ...payload, tag: "cmc-client-bulk-update" });
      realtimeNow(db, staffUserIds(db), payload);
    }

    if (req.flash) req.flash("success", message);
    return res.redirect(returnTo);
  }),
);

router.get(
  "/clients/new",
  asyncHandler(async (req, res) => {
    const prefill = {
      phone: normalizePhone(req.query.phone || ""),
      service: String(req.query.service || "").trim(),
      instructor: String(req.query.instructor || "").trim(),
      returnTo: safeSessionReturnTo(req.query.returnTo),
      enrollSessionId: req.query.enrollSessionId
        ? Number(req.query.enrollSessionId)
        : null,
    };

    if (prefill.returnTo && !prefill.enrollSessionId) {
      const sid = Number(prefill.returnTo.split("/")[2]);
      if (sid) prefill.enrollSessionId = sid;
    }

    res.render("clients/new", {
      title: "Nuovo cliente",
      today: todayISO(),
      error: null,
      prefill,
      form: null,
    });
  }),
);

router.post(
  "/clients",
  asyncHandler(async (req, res) => {
    const {
      fullName,
      phone,
      email,
      status,
      trialType,
      service,
      instructor,
      planKind,
      startDate,
      endDate,
      packageTotal,
      packageRemaining,
      weeklyFrequency,
      notes,
      returnTo,
      enrollSessionId,
    } = req.body;

    const cleanedPhone = normalizePhone(phone);

    const safeReturnTo = safeSessionReturnTo(returnTo);
    let enrollSid = enrollSessionId ? Number(enrollSessionId) : null;
    if (safeReturnTo && !enrollSid) {
      enrollSid = Number(safeReturnTo.split("/")[2]) || null;
    }

    const prefill = {
      phone: cleanedPhone,
      service: String(service || "").trim(),
      instructor: String(instructor || "").trim(),
      returnTo: safeReturnTo,
      enrollSessionId: enrollSid,
    };

    const form = {
      fullName: String(fullName || "").trim(),
      phone: cleanedPhone,
      email: String(email || "").trim(),
      status: safeEnum(status, CLIENT_STATUS_VALUES, "trial"),
      trialType: safeEnum(trialType, CLIENT_TRIAL_TYPE_VALUES, "free"),
      service: safeEnum(service, CLIENT_SERVICE_VALUES, "matwork"),
      instructor: safeEnum(instructor, ACTIVE_INSTRUCTOR_KEYS, "aurora"),
      planKind: safeEnum(planKind, CLIENT_PLAN_KIND_VALUES, "monthly"),
      startDate: startDate || todayISO(),
      endDate: endDate || "",
      packageTotal: String(packageTotal ?? "0"),
      packageRemaining: String(packageRemaining ?? "0"),
      weeklyFrequency: String(weeklyFrequency ?? "1"),
      notes: String(notes || "").trim(),
    };

    if (!form.fullName || !cleanedPhone) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Nome e telefono sono obbligatori.",
        prefill,
        form,
      });
    }

    if (status && !CLIENT_STATUS_VALUES.includes(String(status))) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Stato non valido.",
        prefill,
        form,
      });
    }

    if (service && !CLIENT_SERVICE_VALUES.includes(String(service))) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Servizio non valido.",
        prefill,
        form,
      });
    }

    if (instructor && !CLIENT_INSTRUCTOR_VALUES.includes(String(instructor))) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Insegnante non valido.",
        prefill,
        form,
      });
    }

    if (planKind && !CLIENT_PLAN_KIND_VALUES.includes(String(planKind))) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Tipo piano non valido.",
        prefill,
        form,
      });
    }

    if (trialType && !CLIENT_TRIAL_TYPE_VALUES.includes(String(trialType))) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Tipo prova non valido.",
        prefill,
        form,
      });
    }

    if (form.startDate && !isValidISODate(form.startDate)) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Data di inizio non valida.",
        prefill,
        form,
      });
    }

    if (form.endDate && !isValidISODate(form.endDate)) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Data di fine non valida.",
        prefill,
        form,
      });
    }

    if (form.endDate && form.startDate && form.endDate < form.startDate) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "La data di fine deve essere successiva all'inizio.",
        prefill,
        form,
      });
    }

    const parsedPackageTotal = Number(form.packageTotal || 0);
    const parsedPackageRemaining = Number(form.packageRemaining || 0);
    const parsedWeeklyFrequency = Number(form.weeklyFrequency || 1);
    if (
      !Number.isFinite(parsedPackageTotal) ||
      !Number.isFinite(parsedPackageRemaining) ||
      parsedPackageTotal < 0 ||
      parsedPackageRemaining < 0
    ) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Valori pacchetto non validi.",
        prefill,
        form,
      });
    }
    if (
      !Number.isFinite(parsedWeeklyFrequency) ||
      parsedWeeklyFrequency < 0 ||
      parsedWeeklyFrequency > 14
    ) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Frequenza settimanale non valida.",
        prefill,
        form,
      });
    }

    const phoneRows = await exec('SELECT phone FROM clients');
    const exists = phoneRows.rows.some(
      (c) => normalizePhone(c.phone || "") === cleanedPhone,
    );
    if (exists) {
      return res.render("clients/new", {
        title: "Nuovo cliente",
        today: todayISO(),
        error: "Esiste già un cliente con questo telefono.",
        prefill,
        form,
      });
    }

    const now = new Date().toISOString();

    const client = {
      fullName: form.fullName,
      phone: cleanedPhone,
      email: form.email,
      status: form.status,
      trialType: form.trialType || "none",
      service: form.service,
      instructor: form.instructor,
      planKind: form.planKind,
      startDate: form.startDate || todayISO(),
      endDate: form.endDate || defaultMonthlyEndDate(form.startDate || todayISO()),
      packageTotal: parsedPackageTotal,
      packageRemaining: parsedPackageRemaining,
      weeklyFrequency: Math.trunc(parsedWeeklyFrequency),
      notes: form.notes,

      lastContactedAt: null,
      snoozedUntil: null,
      nextFollowupDate: "",

      createdAt: now,
      updatedAt: now,
    };

    if (
      client.status === "trial" &&
      (!client.trialType || client.trialType === "none")
    ) {
      client.trialType = "free";
    }
    if (client.status !== "trial") client.trialType = "none";
    if (client.service === "counseling") client.instructor = "aurora";
    if (client.planKind !== "package") {
      client.packageTotal = 0;
      client.packageRemaining = 0;
    }

    const result = await insertClient(client, {
      enrollSessionId: safeReturnTo ? enrollSid : null,
      returnDetails: true,
    });
    const id = result.id;
    // Notifications load only their small recipient tables, never receipt files.
    try {
      const db = await readDb({ tables: ['users', 'push_subscriptions'] });
      const payload = { title: 'Studio Demo', body: 'Nuovo cliente creato.', url: `/clients/${id}` };
      pushNow(db, staffUserIds(db), { ...payload, tag: `cmc-client-new-${id}` });
      realtimeNow(db, staffUserIds(db), payload);
    } catch (error) { console.error('[clients] Notification preparation failed:', error.message); }
    if (safeReturnTo && enrollSid) {
      return res.redirect(addQuery(safeReturnTo, result.enrolled
        ? { added: id }
        : { created: id, full: result.sessionExists ? 1 : undefined }));
    }
    if (req.flash) req.flash('success', 'Cliente creato.');
    res.redirect(`/clients/${id}`);
  }),
);

router.get(
  "/clients/:id",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);

    // Direct SQL: get only this client (instead of loading ALL data)
    const client = await getFullClientById(id);
    if (!client) {
      if (req.flash) req.flash("error", "Cliente non trovato.");
      return res.status(404).render("404", { title: "Non trovato" });
    }

    const canSeeMoney = userCanSeeMoney(req);

    // Direct SQL: targeted queries (instead of loading all payments/enrollments)
    const [paymentsForSummary, enrollments, sharedReceiptUploadUrl, rawReceiptLinkActivity, receipts, clientRenewals, clientPromotions] = await Promise.all([
      getPaymentsByClientId(id),
      getEnrollmentsByClientId(id),
      canSeeMoney ? buildSharedReceiptUploadUrl(req) : Promise.resolve(''),
      getReceiptUploadActivityByClientId(id),
      getReceiptsByClientId(id),
      getClientRenewalsByClientId(id, { limit: 50 }),
      canSeeMoney ? promotions.clientPromotions(id) : [],
    ]);
    const clientServiceSummary = deriveClientServiceSummary(
      paymentsForSummary,
      client,
    );
    const rawPayments = canSeeMoney ? paymentsForSummary : [];
    const payments = canSeeMoney
      ? addServiceBreakdownToPayments(rawPayments)
      : [];
    const byService = canSeeMoney
      ? sumPaymentsByService(rawPayments)
      : { counseling: 0, matwork: 0, reformer: 0 };
    const receiptLinkActivity = decorateReceiptLinkActivity(rawReceiptLinkActivity);

    res.render("clients/show", {
      title: client.fullName,
      client,
      clientServiceSummary,
      payments,
      paymentServiceTotals: {
        counseling: byService.counseling || 0,
        prepost: byService.prepost || 0,
        matwork: byService.matwork || 0,
        reformer: byService.reformer || 0,
        pilates: (byService.matwork || 0) + (byService.reformer || 0),
      },
      enrollments,
      receipts,
      sharedReceiptUploadUrl,
      receiptLinkActivity,
      statusBadge,
      serviceLabel,
      instructorLabel,
      telHref,
      whatsappHref,
      clientRenewals,
      clientPromotions,
      renewalsV2Enabled: renewalsV2Enabled(),
      gapPolicyValues: GAP_POLICY_VALUES,
    });
  }),
);

router.get(
  "/clients/:id/edit",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const client = await getFullClientById(id);
    if (!client) {
      if (req.flash) req.flash("error", "Cliente non trovato.");
      return res.status(404).render("404", { title: "Non trovato" });
    }

    res.render("clients/edit", {
      title: "Modifica cliente",
      client,
      error: null,
    });
  }),
);

router.put(
  "/clients/:id",
  asyncHandler(async (req, res) => {
    const db = ensureArrays(await readDb({ tables: ['clients', 'users', 'push_subscriptions'] }));
    const id = Number(req.params.id);

    const client = (db.clients || []).find((c) => c.id === id);
    if (!client) {
      if (req.flash) req.flash("error", "Cliente non trovato.");
      return res.status(404).render("404", { title: "Non trovato" });
    }

    const before = {
      status: client.status,
      endDate: client.endDate,
      planKind: client.planKind,
      packageRemaining: client.packageRemaining,
      service: client.service,
      instructor: client.instructor,
    };

    const {
      fullName,
      phone,
      email,
      status,
      trialType,
      service,
      instructor,
      planKind,
      startDate,
      endDate,
      packageTotal,
      packageRemaining,
      weeklyFrequency,
      notes,
    } = req.body;

    const cleanedPhone = normalizePhone(phone);
    if (!fullName || !cleanedPhone) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Nome e telefono sono obbligatori.",
      });
    }

    if (status && !CLIENT_STATUS_VALUES.includes(String(status))) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Stato non valido.",
      });
    }
    if (service && !CLIENT_SERVICE_VALUES.includes(String(service))) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Servizio non valido.",
      });
    }
    if (instructor && !CLIENT_INSTRUCTOR_VALUES.includes(String(instructor))) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Insegnante non valido.",
      });
    }
    if (planKind && !CLIENT_PLAN_KIND_VALUES.includes(String(planKind))) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Tipo piano non valido.",
      });
    }
    if (trialType && !CLIENT_TRIAL_TYPE_VALUES.includes(String(trialType))) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Tipo prova non valido.",
      });
    }
    if (startDate && !isValidISODate(startDate)) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Data di inizio non valida.",
      });
    }
    if (endDate && !isValidISODate(endDate)) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Data di fine non valida.",
      });
    }
    const nextStartDate = startDate || client.startDate;
    const nextEndDate = endDate || client.endDate;
    if (nextStartDate && nextEndDate && nextEndDate < nextStartDate) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "La data di fine deve essere successiva all'inizio.",
      });
    }
    const parsedPackageTotal = Number(packageTotal || 0);
    const parsedPackageRemaining = Number(packageRemaining || 0);
    const parsedWeeklyFrequency = Number(weeklyFrequency || 1);
    if (
      !Number.isFinite(parsedPackageTotal) ||
      !Number.isFinite(parsedPackageRemaining) ||
      parsedPackageTotal < 0 ||
      parsedPackageRemaining < 0
    ) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Valori pacchetto non validi.",
      });
    }
    if (
      !Number.isFinite(parsedWeeklyFrequency) ||
      parsedWeeklyFrequency < 0 ||
      parsedWeeklyFrequency > 14
    ) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Frequenza settimanale non valida.",
      });
    }

    const duplicate = (db.clients || []).some(
      (c) => c.id !== id && normalizePhone(c.phone || "") === cleanedPhone,
    );
    if (duplicate) {
      return res.render("clients/edit", {
        title: "Modifica cliente",
        client,
        error: "Esiste già un cliente con questo telefono.",
      });
    }

    client.fullName = String(fullName).trim();
    client.phone = cleanedPhone;
    client.email = String(email || "").trim();
    client.status = safeEnum(status, CLIENT_STATUS_VALUES, client.status);
    client.trialType =
      client.status === "trial"
        ? safeEnum(trialType, CLIENT_TRIAL_TYPE_VALUES, "free")
        : "none";
    client.service = safeEnum(service, CLIENT_SERVICE_VALUES, client.service);
    client.instructor = safeEnum(
      instructor,
      CLIENT_INSTRUCTOR_VALUES,
      client.instructor,
    );
    client.planKind = safeEnum(planKind, CLIENT_PLAN_KIND_VALUES, client.planKind);
    client.startDate = startDate || client.startDate;
    client.endDate = endDate || client.endDate;
    client.packageTotal = parsedPackageTotal;
    client.packageRemaining = parsedPackageRemaining;
    client.weeklyFrequency = Math.trunc(parsedWeeklyFrequency);
    client.notes = String(notes || "").trim();
    if (client.service === "counseling") {
      client.instructor = "aurora";
    }
    if (client.planKind !== "package") {
      client.packageTotal = 0;
      client.packageRemaining = 0;
    }
    client.updatedAt = new Date().toISOString();

    await writeDb(db);

    const after = {
      status: client.status,
      endDate: client.endDate,
      planKind: client.planKind,
      packageRemaining: client.packageRemaining,
      service: client.service,
      instructor: client.instructor,
    };

    const changes = [];

    if (before.status !== after.status) {
      changes.push(
        `stato ${statusLabel(before.status)} → ${statusLabel(after.status)}`,
      );
    }

    if (before.endDate !== after.endDate && after.endDate) {
      changes.push(`fine ${after.endDate}`);
    }

    if (before.planKind !== after.planKind) {
      changes.push(
        `piano ${before.planKind || "—"} → ${after.planKind || "—"}`,
      );
    }

    if (changes.length) {
      const payload = {
        title: "Studio Demo",
        body: `Cliente aggiornato: ${changes.join(" · ")}`,
        url: `/clients/${id}`,
      };

      pushNow(db, staffUserIds(db), {
        ...payload,
        tag: `cmc-client-upd-${id}`,
      });
      realtimeNow(db, staffUserIds(db), payload);
    }

    if (req.flash) req.flash("success", "Cliente aggiornato.");
    res.redirect(`/clients/${id}`);
  }),
);

router.delete(
  "/clients/:id",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);

    // Direct SQL delete (cascading: payments, enrollments, receipts)
    await deleteClientById(id);

    // Push notification (non-blocking)
    try {
      const db = await readDb({ tables: ['users', 'push_subscriptions'] });
      const payload = {
        title: "Studio Demo",
        body: "Cliente eliminato.",
        url: "/clients",
      };
      pushNow(db, adminUserIds(db), { ...payload, tag: "cmc-client-deleted" });
      realtimeNow(db, adminUserIds(db), payload);
    } catch (_) {}

    if (req.flash) req.flash("success", "Cliente eliminato.");
    res.redirect("/clients");
  }),
);

router.post(
  "/clients/:id/renew",
  asyncHandler(async (req, res) => {
    const db = ensureArrays(await readDb({ tables: ['clients', 'users', 'push_subscriptions'] }));
    const id = Number(req.params.id);

    const client = (db.clients || []).find((c) => c.id === id);
    if (!client) {
      if (req.flash) req.flash("error", "Cliente non trovato.");
      return res.status(404).render("404", { title: "Non trovato" });
    }

    const beforeEnd = String(client.endDate || "");
    const beforeStatus = String(client.status || "");
    const beforeTrialType = String(client.trialType || "");
    const nowISO = new Date().toISOString();

    if (!renewalsV2Enabled()) {
      const status = req.body.status;
      const requestedMode = safeEnum(
        req.body.renewalMode,
        RENEWAL_MODE_VALUES,
        "custom",
      );
      const rawEndDate = String(
        req.body.endDate || req.body.customEndDate || "",
      ).trim();
      let endDate = rawEndDate;

      // Legacy shortcut support (list/dashboard button): renew one month.
      if (!endDate && requestedMode === "one_month") {
        const today = todayISO();
        const currentEndDate = String(client.endDate || "").trim();
        if (isValidISODate(currentEndDate) && currentEndDate >= today) {
          endDate = dayjs(currentEndDate).add(1, "month").format("YYYY-MM-DD");
        } else {
          endDate = defaultMonthlyEndDate(today);
        }
      }

      if (endDate && !isValidISODate(endDate)) {
        if (req.flash) req.flash("error", "Data di fine non valida.");
        return res.redirect(`/clients/${id}`);
      }

      if (status && !CLIENT_STATUS_VALUES.includes(String(status))) {
        if (req.flash) req.flash("error", "Stato non valido.");
        return res.redirect(`/clients/${id}`);
      }

      client.status = safeEnum(status, CLIENT_STATUS_VALUES, "active");
      client.trialType = "none";
      if (endDate) client.endDate = endDate;
      client.updatedAt = nowISO;

      await writeDb(db);

      const parts = [];
      if (beforeStatus !== client.status) {
        parts.push(`stato ${statusLabel(beforeStatus)} -> ${statusLabel(client.status)}`);
      }
      if (beforeEnd !== client.endDate && client.endDate) {
        parts.push(`fine ${client.endDate}`);
      }

      const payload = {
        title: "Studio Demo",
        body: parts.length
          ? `Rinnovo cliente: ${parts.join(" | ")}`
          : "Rinnovo cliente registrato.",
        url: `/clients/${id}`,
      };

      pushNow(db, staffUserIds(db), {
        ...payload,
        tag: `cmc-client-renew-${id}`,
      });
      realtimeNow(db, staffUserIds(db), payload);

      return res.redirect(`/clients/${id}`);
    }

    const requestedMode = safeEnum(
      req.body.renewalMode,
      RENEWAL_MODE_VALUES,
      req.body.customEndDate || req.body.endDate ? "custom" : "one_month",
    );
    const customEndDate = String(
      req.body.customEndDate || req.body.endDate || "",
    ).trim();
    const gapPolicy = safeGapPolicy(req.body.gapPolicy);

    let renewal = null;
    try {
      renewal = buildManualRenewal({
        client,
        mode: requestedMode,
        customEndDate,
        gapPolicy,
        referenceDate: todayISO(),
      });
    } catch (e) {
      if (req.flash) {
        if (e && e.code === "gap_policy_required") {
          req.flash(
            "error",
            "Cliente scaduto: scegli da dove ripartire prima del rinnovo.",
          );
        } else {
          req.flash("error", e && e.message ? e.message : "Rinnovo non valido.");
        }
      }
      return res.redirect(`/clients/${id}`);
    }

    Object.assign(client, toClientPatch(renewal, nowISO));
    await writeDb(db);

    const sessionUser = req.session && req.session.user ? req.session.user : null;
    await insertClientRenewal({
      clientId: id,
      source: "manual_client",
      paymentId: null,
      months: Number(renewal.months || 0),
      gapPolicy: renewal.gapPolicy || null,
      oldEndDate: beforeEnd,
      newEndDate: client.endDate,
      oldStatus: beforeStatus,
      newStatus: client.status,
      oldTrialType: beforeTrialType,
      newTrialType: client.trialType,
      userId: sessionUser ? sessionUser.id : null,
      username: sessionUser ? sessionUser.username : "",
      note:
        requestedMode === "custom"
          ? "Rinnovo manuale con data personalizzata"
          : "Rinnovo manuale 1 mese",
      createdAt: nowISO,
    });

    const parts = [];
    if (beforeEnd !== client.endDate && client.endDate) {
      parts.push(`fine ${client.endDate}`);
    }
    if (renewal.gapPolicy) {
      parts.push(
        renewal.gapPolicy === "from_payment"
          ? "ripartenza da pagamento"
          : "continuita da scadenza",
      );
    }

    const payload = {
      title: "Studio Demo",
      body: parts.length
        ? `Rinnovo cliente: ${parts.join(" | ")}`
        : "Rinnovo cliente registrato.",
      url: `/clients/${id}`,
    };

    pushNow(db, staffUserIds(db), {
      ...payload,
      tag: `cmc-client-renew-${id}`,
    });
    realtimeNow(db, staffUserIds(db), payload);

    if (req.flash) req.flash("success", "Rinnovo registrato.");
    return res.redirect(`/clients/${id}`);
  }),
);

// Old bookmarks remain valid; coverage is reconciled automatically on startup.
router.get('/clients/:id/renewals/reconcile', (req, res) => {
  return res.redirect(`/clients/${Number(req.params.id)}`);
});

module.exports = router;
