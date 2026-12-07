// Controllo pagamenti del mese: tutti i clienti, chi ha pagato (quanto, come,
// quando) e chi è da controllare. Pensato per una verifica a mano, su carta o
// in Excel, contro la cassa dei contanti e l'estratto conto dei bonifici.
//
// "Da controllare" usa la stessa regola della pagina "Da incassare" (abbonamento
// mensile atteso e non pagato) e in più segnala ciò che quella pagina non vede:
// chi viene a lezione pur risultando sospeso/scaduto/in prova, chi ha pagato ma
// in anagrafica risulta sospeso, e i bonifici caricati ma non ancora registrati.
// Nessuna dipendenza dal database: riceve le righe già lette.
const dayjs = require("dayjs");
const { clientEffectiveStatus } = require("./helpers");
const { monthlyPaymentExpectation } = require("./monthlyPaymentExpectation");

const MONTHS = [
  "gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno",
  "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre",
];
const METHODS = [
  { key: "cash", label: "Contanti" },
  { key: "transfer", label: "Bonifico" },
  { key: "card", label: "Carta / POS" },
  { key: "other", label: "Altro" },
];
const METHOD_LABEL = Object.fromEntries(METHODS.map((m) => [m.key, m.label]));
const STATUS_LABEL = {
  active: "Attivo",
  trial: "In prova",
  expired: "Scaduto",
  suspended: "Sospeso",
};
const SERVICE_SHORT = {
  matwork: "Matwork",
  reformer: "Reformer",
  prepost: "Pre/Post Parto",
  counseling: "Counseling",
};
const FREE_AMOUNT_LABELS = new Set(["", "importo personalizzato", "bonifico manuale", "bonifico auto", "custom"]);

class PaymentCheckError extends Error {}

function monthLabel(month) {
  const d = dayjs(`${month}-01`);
  return `${MONTHS[d.month()]} ${d.year()}`;
}

function parseMonth(value, today) {
  const raw = String(value || "").trim();
  if (!raw) return String(today).slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) throw new PaymentCheckError("Mese non valido.");
  return raw;
}

// 7210 € -> "7.210,00 €" (sempre con il punto delle migliaia, anche sotto le 5 cifre).
function euro(cents) {
  const n = Math.round(Number(cents || 0));
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  const units = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}${units},${String(abs % 100).padStart(2, "0")} €`;
}

function dateShort(iso) {
  const s = String(iso || "");
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? `${s.slice(8, 10)}/${s.slice(5, 7)}` : "";
}

function dateLong(iso) {
  const s = String(iso || "");
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : "";
}

function cleanName(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function methodLabel(method) {
  return METHOD_LABEL[String(method || "")] || (method ? String(method) : "—");
}

// "Per cosa": la voce di listino; per gli importi liberi il tipo di lezione.
function paymentPurpose(payment) {
  if (payment.promotionName) return String(payment.promotionName);
  const label = String(payment.priceItemLabel || "").trim();
  const key = String(payment.priceItemKey || "").trim();
  if (label && key !== "custom" && !FREE_AMOUNT_LABELS.has(label.toLowerCase())) return label;
  const service = SERVICE_SHORT[String(payment.service || "")] || "";
  return service ? `${service} (importo libero)` : "Importo libero";
}

function toPayment(row) {
  return {
    id: Number(row.id),
    clientId: row.clientId == null ? null : Number(row.clientId),
    date: String(row.date || ""),
    competenceMonth: row.competenceMonth ?? null,
    promotionInstallmentId: row.promotionInstallmentId ?? null,
    cents: Math.round(Number(row.amountCents || 0)),
    method: String(row.method || ""),
    methodLabel: methodLabel(row.method),
    purpose: paymentPurpose(row),
    service: String(row.service || ""),
  };
}

function receiptAmount(r) {
  const manual = r.manualAmountCents == null ? null : Number(r.manualAmountCents);
  const extracted = r.amountCentsExtracted == null ? null : Number(r.amountCentsExtracted);
  if (Number.isFinite(manual) && manual > 0) return manual;
  if (Number.isFinite(extracted) && extracted > 0) return extracted;
  return null;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function buildPaymentCheckModel(data, { month, today, exemptIds = [], printedAt = "" }) {
  const exempt = new Set(Array.from(exemptIds, Number));
  const clients = (data.clients || []).map((c) => ({ ...c, id: Number(c.id) }));
  const monthPayments = (data.monthPayments || []).map(toPayment)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const previousPayments = (data.previousPayments || []).map(toPayment);
  const lastBefore = new Map((data.lastPaymentsBefore || []).map((r) => [Number(r.clientId), toPayment(r)]));
  const lessons = new Map((data.lessonCounts || []).map((r) => [Number(r.clientId), Number(r.lessons || 0)]));
  const receiptsByClient = new Map();
  for (const r of data.pendingReceipts || []) {
    const cid = Number(r.clientId);
    if (!receiptsByClient.has(cid)) receiptsByClient.set(cid, []);
    receiptsByClient.get(cid).push({
      id: Number(r.id),
      cents: receiptAmount(r),
      uploaded: String(r.createdAt || "").slice(0, 10),
      transferDate: String(r.manualTransferDate || r.transferDate || "").slice(0, 10),
    });
  }
  const byClient = (list) => {
    const map = new Map();
    for (const p of list) {
      if (p.clientId == null) continue;
      if (!map.has(p.clientId)) map.set(p.clientId, []);
      map.get(p.clientId).push(p);
    }
    return map;
  };
  const openPromotions = byClient(data.promotionCollection?.open || []);
  const coveredServices = data.promotionCollection?.services;
  const paidByClient = byClient(monthPayments);
  const prevByClient = byClient(previousPayments);
  const monthStart = `${month}-01`;
  const monthEnd = dayjs(monthStart).endOf("month").format("YYYY-MM-DD");
  const current = today >= monthStart && today <= monthEnd;
  const future = today < monthStart;
  const mLabel = monthLabel(month);
  const monthName = MONTHS[dayjs(monthStart).month()];

  const rows = clients.map((client) => {
    const paid = paidByClient.get(client.id) || [];
    const previous = prevByClient.get(client.id) || [];
    const effective = clientEffectiveStatus(client, today);
    const isExempt = exempt.has(client.id);
    // Stato come scritto in anagrafica (quello che si vede nella scheda cliente).
    const stored = String(client.status || "");
    const statusLabel = isExempt ? "Esente" : STATUS_LABEL[stored] || STATUS_LABEL[effective] || "—";
    const nLessons = lessons.get(client.id) || 0;
    const pendingReceipts = receiptsByClient.get(client.id) || [];
    const paidCents = paid.reduce((n, p) => n + p.cents, 0);
    const prevCents = previous.reduce((n, p) => n + p.cents, 0);
    const reasons = [];
    const notes = [];

    if (!isExempt) {
      const expectation = monthlyPaymentExpectation({
        client,
        payments: previous.concat(paid).filter(payment => !payment.promotionInstallmentId),
        coveredServices: coveredServices?.get(client.id),
        month,
        today,
      });
      const lessonText = nLessons ? `${plural(nLessons, "lezione", "lezioni")} a ${monthName} in calendario` : "";
      if (expectation.shouldCollect) {
        const base = current || future ? "abbonamento attivo, non ancora pagato" : "abbonamento attivo, nessun pagamento";
        reasons.push(lessonText ? `${base} (${lessonText})` : base);
      } else if (!paid.length && !coveredServices?.has(client.id)) {
        if (nLessons) {
          if (stored === "suspended" || stored === "expired") {
            reasons.push(`in anagrafica è «${statusLabel}» ma ha ${lessonText}`);
          } else if (stored === "trial" || effective === "trial") {
            reasons.push(`in prova, ha ${lessonText} (prova Matwork gratuita, Reformer 25 €)`);
          } else {
            reasons.push(`nessun pagamento ma ha ${lessonText}`);
          }
        }
      } else if (stored === "suspended") {
        reasons.push("ha pagato ma in anagrafica è «Sospeso»: va riattivato");
      }
      for (const line of openPromotions.get(client.id) || []) {
        reasons.push(`${line.terms.name} · rata ${line.position} da ${euro(line.amountCents)} · ${dateShort(line.dueOn)}`);
      }
      for (const r of pendingReceipts) {
        reasons.push(`bonifico caricato il ${dateShort(r.uploaded)}${r.cents ? ` (${euro(r.cents)})` : ""} ma non registrato`);
      }
    }

    if (paid.length && previous.length && paidCents !== prevCents) {
      notes.push(`mese prima: ${euro(prevCents)}`);
    }
    const last = lastBefore.get(client.id) || null;
    return {
      clientId: client.id,
      name: cleanName(client.fullName) || `Cliente n. ${client.id}`,
      phone: String(client.phone || "").trim(),
      status: isExempt ? "exempt" : stored || effective,
      statusLabel,
      exempt: isExempt,
      lessons: nLessons,
      paid,
      paidCents,
      lastBefore: last,
      lastBeforeText: last
        ? `ultimo: ${dateLong(last.date)} · ${euro(last.cents)} · ${last.methodLabel.toLowerCase()}`
        : "mai pagato",
      pendingReceipts,
      check: reasons.length > 0,
      reasons,
      notes,
    };
  }).sort((a, b) => a.name.localeCompare(b.name, "it", { sensitivity: "base" }));

  const orphanPayments = monthPayments.filter((p) => p.clientId == null || !clients.some((c) => c.id === p.clientId));
  const totalCents = monthPayments.reduce((n, p) => n + p.cents, 0);
  const byMethod = METHODS.map((m) => {
    const list = monthPayments.filter((p) => p.method === m.key);
    return { method: m.key, label: m.label, count: list.length, cents: list.reduce((n, p) => n + p.cents, 0) };
  });
  const knownMethods = new Set(METHODS.map((m) => m.key));
  const unknown = monthPayments.filter((p) => !knownMethods.has(p.method));
  if (unknown.length) {
    byMethod.push({ method: "?", label: "Senza metodo", count: unknown.length, cents: unknown.reduce((n, p) => n + p.cents, 0) });
  }

  const submissions = (data.pendingSubmissions || []).map((s) => ({
    id: Number(s.id),
    uploaded: String(s.createdAt || "").slice(0, 10),
    name: cleanName(s.declaredClientName || s.detectedPayerName) || "nome non letto",
  }));

  return {
    month,
    label: mLabel,
    monthName,
    current,
    future,
    today,
    asOfText: current
      ? `Situazione al ${dateLong(today)}: il mese non è ancora finito`
      : future ? "Mese non ancora iniziato" : `Mese concluso · dati al ${dateLong(today)}`,
    printedAt,
    rows,
    toCheck: rows.filter((r) => r.check),
    orphanPayments,
    pendingSubmissions: submissions,
    totals: {
      payments: monthPayments.length,
      cents: totalCents,
      byMethod,
      peoplePaid: rows.filter((r) => r.paid.length).length,
      clients: rows.length,
      toCheck: rows.filter((r) => r.check).length,
    },
  };
}

module.exports = {
  PaymentCheckError,
  buildPaymentCheckModel,
  dateLong,
  dateShort,
  euro,
  monthLabel,
  parseMonth,
  paymentPurpose,
};
