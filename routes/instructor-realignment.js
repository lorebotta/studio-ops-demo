const express = require("express");
const crypto = require("crypto");
const multer = require("multer");

const { readInstructorRealignmentSnapshot, applyInstructorRealignment } = require("../src/store");
const { asyncHandler } = require("../src/middleware");
const { instructorLabel } = require("../src/instructors");
const {
  InstructorRealignmentError,
  parseInstructorRealignmentPlan,
  reviewInstructorRealignment,
  serviceLabel,
} = require("../src/instructorRealignment");

const router = express.Router();
const ROUTE = "/payments/riallinea-insegnanti";
const planFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 2 },
});

function sessionUser(req) {
  const user = req.session && req.session.user;
  return user ? { id: user.id, username: user.username } : null;
}

function render(req, res, details = {}) {
  if (!req.session.instructorRealignmentCsrf) {
    req.session.instructorRealignmentCsrf = crypto.randomBytes(24).toString("hex");
  }
  res.set("Cache-Control", "no-store");
  return res.render("payments/instructor-realignment", {
    title: "Riallinea insegnanti",
    route: ROUTE,
    token: req.session.instructorRealignmentCsrf,
    review: null,
    applied: false,
    error: "",
    instructorLabel,
    serviceLabel,
    ...details,
  });
}

router.get(ROUTE, (req, res) => render(req, res));

router.get(`${ROUTE}/stato.json`, asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.attachment("studio-cmc-insegnanti.json");
  return res.json({ version: 1, ...await readInstructorRealignmentSnapshot() });
}));

router.post(ROUTE, planFile.single("plan"), asyncHandler(async (req, res) => {
  if (!req.session.instructorRealignmentCsrf || req.body.token !== req.session.instructorRealignmentCsrf) {
    return render(req, res.status(403), { error: "Riapri questa pagina prima di inviare il piano." });
  }
  if (!req.file || !["preview", "apply"].includes(req.body.action)) {
    return render(req, res.status(400), { error: "Seleziona il file JSON del piano." });
  }

  let plan;
  try {
    plan = parseInstructorRealignmentPlan(req.file.buffer);
  } catch (error) {
    if (!(error instanceof InstructorRealignmentError)) throw error;
    return render(req, res.status(422), { error: error.message });
  }

  const digest = crypto.createHash("sha256").update(req.file.buffer).digest("hex");
  if (req.body.action === "preview") {
    const review = reviewInstructorRealignment(plan, await readInstructorRealignmentSnapshot());
    req.session.instructorRealignmentPreview = review.conflicts.length
      ? null
      : { digest, expiresAt: Date.now() + 10 * 60 * 1000 };
    return render(req, res, { review });
  }

  const preview = req.session.instructorRealignmentPreview;
  if (!preview || preview.digest !== digest || preview.expiresAt <= Date.now()) {
    return render(req, res.status(409), { error: "Controlla di nuovo lo stesso file prima di applicarlo." });
  }
  req.session.instructorRealignmentPreview = null;
  try {
    const review = await applyInstructorRealignment(plan, { user: sessionUser(req) });
    if (review.conflicts.length) return render(req, res.status(409), { review });
    return render(req, res, { review, applied: true });
  } catch (error) {
    if (!(error instanceof InstructorRealignmentError)) throw error;
    return render(req, res.status(409), { error: error.message });
  }
}));

module.exports = router;
