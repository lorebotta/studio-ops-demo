#!/usr/bin/env node

require("dotenv").config();

const {
  applyDuplicateBankTransferCleanup,
} = require("../src/bankTransferDuplicateCleanup");

function parseArgs(argv) {
  const out = {
    dryRun: true,
    month: "",
    clientId: null,
    strategy: "verified-else-latest",
    json: false,
  };

  for (const raw of argv) {
    const arg = String(raw || "").trim();
    if (!arg) continue;
    if (arg === "--apply") {
      out.dryRun = false;
      continue;
    }
    if (arg === "--json") {
      out.json = true;
      continue;
    }
    if (arg.startsWith("--month=")) {
      out.month = arg.slice("--month=".length);
      continue;
    }
    if (arg.startsWith("--clientId=")) {
      const clientId = Number(arg.slice("--clientId=".length));
      out.clientId = Number.isFinite(clientId) && clientId > 0 ? clientId : null;
      continue;
    }
    if (arg.startsWith("--strategy=")) {
      out.strategy = arg.slice("--strategy=".length);
      continue;
    }
  }

  return out;
}

function printHumanReport(result) {
  console.log(
    `[bank-transfer-dedup] mode=${result.dryRun ? "dry-run" : "apply"} groups=${Number(
      result.stats && result.stats.groupsFound ? result.stats.groupsFound : 0,
    )}`,
  );

  if (!result.groups.length) {
    console.log("[bank-transfer-dedup] Nessun duplicato individuato.");
    return;
  }

  for (const group of result.groups) {
    console.log("");
    console.log(
      `- Cliente #${group.clientId} ${group.clientName} | mese ${group.competenceMonth}`,
    );
    console.log(
      `  keeper: ricevuta #${group.keeper && group.keeper.id} (${group.keeper && group.keeper.filename})` +
        ` -> pagamento #${group.keeper && group.keeper.payment ? group.keeper.payment.id : "-"}`,
    );
    console.log(
      `  apply: ${group.safeToApply ? "safe" : "skip"}${group.reason ? ` (${group.reason})` : ""}`,
    );
    for (const duplicate of group.duplicates || []) {
      console.log(
        `  dup: ricevuta #${duplicate.id} (${duplicate.filename}) -> pagamento #${
          duplicate.payment ? duplicate.payment.id : "-"
        } ${duplicate.payment ? `EUR ${(Number(duplicate.payment.amountCents || 0) / 100).toFixed(2)}` : ""}`,
      );
    }
  }

  console.log("");
  console.log(JSON.stringify(result.stats, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await applyDuplicateBankTransferCleanup(args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  printHumanReport(result);
}

main().catch((err) => {
  console.error("[bank-transfer-dedup] errore:", err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
