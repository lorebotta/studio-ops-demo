const express = require("express");
const dayjs = require("dayjs");

const {
  autoExpireClientsSql,
  getDashboardCounts,
  getDashboardUpcomingWithSlots,
  getDashboardExpiringClients,
  getDashboardTrialsEndingSoon,
  getPaymentsTotalByMonth,
  getPaymentsBreakdownByMonth,
  getDashboardStudioInsights,
} = require("../src/store");
const {
  todayISO,
  serviceLabel,
  instructorLabel,
  fromCents,
} = require("../src/helpers");
const { getDuePaymentsBoard } = require("../src/duePaymentsService");
const { asyncHandler } = require("../src/middleware");
const { kickSharedReceiptRecovery } = require("./receipts");

const router = express.Router();

function userCanSeeMoney(req) {
  const u = req.session && req.session.user ? req.session.user : null;
  return !!u && String(u.role) === "admin";
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const today = todayISO();
    const canSeeMoney = userCanSeeMoney(req);

    kickSharedReceiptRecovery();
    // Direct SQL: auto-expire (single UPDATE instead of readDb + writeDb)
    await autoExpireClientsSql(today);

    const currentMonth = dayjs(today).format("YYYY-MM");
    const boardPromise = canSeeMoney ? getDuePaymentsBoard({
      month: currentMonth, showSnoozed: false, showRecent: false, sort: 'priority', dir: 'asc',
    }) : Promise.resolve(null);
    const prevMonthCandidate = dayjs(today).subtract(1, 'month').format('YYYY-MM');
    const moneyPromise = canSeeMoney ? Promise.all([
      getPaymentsTotalByMonth(currentMonth), getPaymentsTotalByMonth(prevMonthCandidate),
      getPaymentsBreakdownByMonth(currentMonth), getDashboardStudioInsights(today),
    ]) : Promise.resolve(null);
    const [
      { activeCount, trialCount, expiredCount },
      upcomingWithSlots,
      expiring,
      trialsEndingSoon,
      duePaymentsBoard,
      moneyData,
    ] = await Promise.all([
      getDashboardCounts(today),
      getDashboardUpcomingWithSlots(today, 7),
      getDashboardExpiringClients(today, 7),
      getDashboardTrialsEndingSoon(today, 3),
      boardPromise,
      moneyPromise,
    ]);

    if (canSeeMoney) {
      res.locals.duePaymentsCount = Number(
        duePaymentsBoard.counters.dueVisible || 0,
      );
    }

    const month = currentMonth;
    let monthTotal = "—";
    let prevMonth = "";
    let prevMonthTotal = "—";
    let monthTotalCents = 0;
    let prevMonthTotalCents = 0;
    let revenueDelta = 0;
    let byService = [];
    let byInstructor = [];
    let studioInsights = null;

    if (canSeeMoney) {
      const [totalCents, prevTotalCents, breakdown, insights] = moneyData;
      monthTotalCents = Number(totalCents || 0);
      prevMonthTotalCents = Number(prevTotalCents || 0);
      monthTotal = fromCents(totalCents);
      studioInsights = insights;

      prevMonth = prevMonthCandidate;
      prevMonthTotal = fromCents(prevTotalCents);

      if (prevTotalCents === 0 && totalCents > 0) {
        revenueDelta = 100;
      } else if (prevTotalCents === 0) {
        revenueDelta = 0;
      } else {
        revenueDelta = Math.round(((totalCents - prevTotalCents) / prevTotalCents) * 1000) / 10;
      }

      byService = breakdown.byService.map((row) => ({
        label: serviceLabel(row.key),
        value: fromCents(row.cents),
        cents: Number(row.cents || 0),
        pct: totalCents > 0 ? Math.round((Number(row.cents || 0) / totalCents) * 100) : 0,
      }));
      byInstructor = breakdown.byInstructor.map((row) => ({
        label: instructorLabel(row.key),
        value: fromCents(row.cents),
        cents: Number(row.cents || 0),
        pct: totalCents > 0 ? Math.round((Number(row.cents || 0) / totalCents) * 100) : 0,
      }));
    }

    res.render("dashboard", {
      title: "Dashboard",
      today,
      activeCount,
      trialCount,
      expiredCount,
      duePaymentsBoard,
      duePaymentsCount: res.locals.duePaymentsCount || 0,
      upcomingWithSlots,
      expiring,
      trialsEndingSoon,
      month,
      monthTotal,
      monthTotalCents,
      byService,
      byInstructor,
      serviceLabel,
      instructorLabel,
      fromCents,
      canSeeMoney,
      prevMonth,
      prevMonthTotal,
      prevMonthTotalCents,
      revenueDelta,
      studioInsights,
    });
  }),
);

module.exports = router;
