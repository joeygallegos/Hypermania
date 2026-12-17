// Arithmetic is performed on exact signed cents. Model-produced labels and source evidence
// remain auditable; no category, duplicate, or missing month is silently inferred here.

function parseCents(value) {
  if (typeof value !== "string" || !/^-?\d{1,16}(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  return value.startsWith("-") ? -cents : cents;
}

function formatCents(cents) {
  const absolute = cents < 0n ? -cents : cents;
  return `${cents < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}

function averageCents(total, count) {
  if (!count) return null;
  const divisor = BigInt(count);
  const absolute = total < 0n ? -total : total;
  const rounded = (absolute + divisor / 2n) / divisor;
  return formatCents(total < 0n ? -rounded : rounded);
}

function dateValue(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date.getTime() : null;
}

function normalized(value) { return typeof value === "string" ? value.trim().replace(/\s+/g, " ").toLowerCase() : ""; }

function categoryKey(label) { return normalized(label).replace(/^all\s+/, ""); }

function taskCategories(query, requested) {
  const labels = new Map(requested.filter((item) => typeof item === "string" && item.trim())
    .map((label) => [categoryKey(label), label.trim()]));
  // The user's explicit output table is a stronger source of intended category labels than model variations.
  for (const line of query.split("\n")) {
    const columns = line.trim().split("|").map((part) => part.trim()).filter(Boolean);
    if (normalized(columns[0]) !== "month" || normalized(columns.at(-1)) !== "combined total") continue;
    for (const label of columns.slice(1, -1)) labels.set(categoryKey(label), label);
  }
  const subsets = [...query.matchAll(/^\s*-\s+(.+?)\s+is a subset of\s+(.+?)[.]?\s*$/gim)]
    .map((match) => [categoryKey(match[1]), categoryKey(match[2])]);
  const exclusive = [...query.matchAll(/^\s*-\s+(.+?)\s+and\s+(.+?)\s+must not overlap[.]?\s*$/gim)]
    .map((match) => [categoryKey(match[1]), categoryKey(match[2])]);
  return { labels, subsets, exclusive };
}

function transactionCategories(record, task) {
  const labels = Array.isArray(record.categories) ? record.categories : [record.category];
  const categories = new Map();
  for (const label of labels) {
    const key = categoryKey(label);
    if (!key || ["other", "unclassified", "uncategorized", "unknown", "none", "excluded", "ambiguous"].includes(key)) continue;
    if (task.labels.size && !task.labels.has(key)) continue;
    if (!categories.has(key)) categories.set(key, task.labels.get(key) || label.trim());
  }
  for (const [child, parent] of task.subsets) {
    if (categories.has(child) && task.labels.has(parent)) categories.set(parent, task.labels.get(parent));
  }
  return categories;
}

function addToTotal(map, key, label, spending, refund) {
  let total = map.get(key);
  if (!total) { total = { label, cents: 0n, purchases: 0, credits: 0 }; map.set(key, total); }
  total.cents += spending;
  if (refund) total.credits++;
  else total.purchases++;
}

function totalView(total) {
  return { label: total.label, amount: formatCents(total.cents), purchaseCount: total.purchases,
    creditCount: total.credits, transactionCount: total.purchases + total.credits,
    averageNetPerPurchase: averageCents(total.cents, total.purchases) };
}

function verifiedMonths(periods, records, coverageComplete, documentIds) {
  // Completeness requires a verified calendar interval for every account/doc involved.
  // Dates alone from a handful of transactions cannot prove a zero-spending month.
  if (!coverageComplete || !Array.isArray(periods) || !periods.length) return { complete: [], incomplete: [], verified: false };
  const documents = new Set([...documentIds, ...records.map((row) => row.documentId).filter(Boolean)]);
  const accountedDocuments = new Set();
  const accounts = new Map();
  for (const period of periods) {
    const account = normalized(period?.account);
    const start = dateValue(period?.start);
    const end = dateValue(period?.end);
    if (!account || start === null || end === null || end < start || !period.documentId) continue;
    accountedDocuments.add(period.documentId);
    const ranges = accounts.get(account) || [];
    ranges.push([start, end]);
    accounts.set(account, ranges);
  }
  if (!accounts.size || [...documents].some((id) => !accountedDocuments.has(id))
    || records.some((row) => !accounts.has(normalized(row.account)))) return { complete: [], incomplete: [], verified: false };
  const day = 86400000;
  for (const [account, ranges] of accounts) {
    const merged = [];
    for (const range of ranges.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && range[0] <= last[1] + day) last[1] = Math.max(last[1], range[1]);
      else merged.push([...range]);
    }
    accounts.set(account, merged);
  }
  const all = [...accounts.values()].flat();
  const earliest = new Date(Math.min(...all.map((range) => range[0])));
  const latest = Math.max(...all.map((range) => range[1]));
  const cursor = new Date(Date.UTC(earliest.getUTCFullYear(), earliest.getUTCMonth(), 1));
  const complete = [];
  const incomplete = [];
  // Reject implausibly long ranges rather than inventing years of zero spending.
  if (latest - cursor.getTime() > 20 * 366 * day) return { complete: [], incomplete: [], verified: false };
  while (cursor.getTime() <= latest) {
    const start = cursor.getTime();
    const month = cursor.toISOString().slice(0, 7);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    const end = cursor.getTime() - day;
    const covered = [...accounts.values()].every((ranges) => ranges.some((range) => range[0] <= start && range[1] >= end));
    (covered ? complete : incomplete).push(month);
  }
  return { complete, incomplete, verified: true };
}

function calculateDocumentEvidence(query, transactions, { periods = [], coverageComplete = false, requestedCategories = [], documentIds = [] } = {}) {
  if (!Array.isArray(transactions) || !transactions.length) return null;
  const task = taskCategories(query, requestedCategories);
  const categories = new Map();
  for (const [key, label] of task.labels) categories.set(key, { label, cents: 0n, purchases: 0, credits: 0 });
  const merchants = new Map();
  const monthly = new Map();
  const combined = new Map();
  const exact = new Set();
  const references = new Map();
  const possibleDuplicates = new Map();
  const classifications = new Map();
  const transactionAudit = [];
  const exceptions = [];
  const requestedCurrencies = new Set([...query.matchAll(/\b(USD|EUR|GBP|CAD|AUD|NZD|JPY|CHF|INR)\b/gi)].map((match) => match[1].toUpperCase()));
  const explicitCurrency = requestedCurrencies.size === 1 ? [...requestedCurrencies][0] : null;
  const sourceCurrencies = new Set(transactions.map((row) => typeof row?.currency === "string" && /^[A-Z]{3}$/.test(row.currency) ? row.currency : null).filter(Boolean));
  const currency = explicitCurrency || (sourceCurrencies.size === 1 ? [...sourceCurrencies][0] : null);
  let currencyUnverified = false;
  let reviewed = 0;
  let excluded = 0;
  for (const row of transactions) {
    if (!row || typeof row !== "object") { exceptions.push({ reason: "invalid_record" }); continue; }
    reviewed++;
    const source = { documentId: row.documentId, page: row.page, sourceStart: row.sourceStart ?? null, sourceEnd: row.sourceEnd ?? null };
    const audit = { ...source, date: row.date, description: row.description, merchant: row.merchant, account: row.account, quote: row.quote };
    const cents = parseCents(row.amount);
    const date = dateValue(row.date);
    const status = normalized(row.status);
    if (cents === null || date === null || !normalized(row.description)) {
      exceptions.push({ ...audit, amount: row.amount, reason: "invalid_date_description_or_amount" }); continue;
    }
    const account = normalized(row.account);
    const identity = JSON.stringify([account, row.date, normalized(row.description), cents.toString()]);
    const exactKey = row.documentId && Number.isInteger(row.page) && Number.isSafeInteger(row.sourceStart)
      ? JSON.stringify([row.documentId, row.page, row.sourceStart, row.sourceEnd, identity]) : null;
    if (exactKey && exact.has(exactKey)) { excluded++; exceptions.push({ ...audit, reason: "duplicate_source_record" }); continue; }
    if (exactKey) exact.add(exactKey);
    if (account && typeof row.transactionId === "string" && row.transactionId.trim() && row.quote?.includes(row.transactionId)) {
      const reference = JSON.stringify([account, row.transactionId]);
      if (references.get(reference) === identity) { excluded++; exceptions.push({ ...audit, reason: "duplicate_transaction_reference" }); continue; }
      if (references.has(reference)) exceptions.push({ ...audit, reason: "conflicting_transaction_reference" });
      else references.set(reference, identity);
    }
    const merchant = normalized(row.merchant) || normalized(row.description);
    const labels = transactionCategories(row, task);
    const classification = JSON.stringify([...labels.keys()].sort());
    if (classifications.has(merchant) && classifications.get(merchant) !== classification) {
      exceptions.push({ ...audit, reason: "inconsistent_merchant_classification" });
    } else classifications.set(merchant, classification);
    if (["pending", "declined", "reversed"].includes(status)) { excluded++; continue; }
    if (!["posted", "refund", "credit"].includes(status)) {
      exceptions.push({ ...audit, amount: row.amount, reason: "unverified_transaction_status" }); continue;
    }
    if (row.ambiguous === true) { exceptions.push({ ...audit, amount: row.amount, reason: "ambiguous_merchant" }); continue; }
    if ((row.currency && currency && row.currency !== currency) || (!currency && sourceCurrencies.size > 1)) {
      exceptions.push({ ...audit, amount: row.amount, reason: "mixed_or_unresolved_currency" }); continue;
    }
    if (!labels.size) {
      excluded++;
      continue;
    }
    if (row.sourceReviewRequired) exceptions.push({ ...audit, amount: row.amount, reason: "source_amount_or_layout_requires_review" });
    if (!row.currency) currencyUnverified = true;
    if (task.exclusive.some(([left, right]) => labels.has(left) && labels.has(right))) {
      exceptions.push({ ...audit, amount: row.amount, reason: "mutually_exclusive_categories" });
      continue;
    }
    const refund = status === "refund" || status === "credit";
    if ((refund && cents <= 0n) || (!refund && cents >= 0n)) {
      exceptions.push({ ...audit, amount: row.amount, reason: "unexpected_amount_direction" }); continue;
    }
    if (account && possibleDuplicates.has(identity) && possibleDuplicates.get(identity) !== row.documentId) {
      exceptions.push({ ...audit, amount: row.amount, reason: "possible_overlap_retained_pending_review" });
    }
    if (account) possibleDuplicates.set(identity, row.documentId);
    // Signed source amounts are debit-negative. Display spending as positive and credits as negative.
    const spending = -cents;
    const month = row.date.slice(0, 7);
    for (const [key, label] of labels) {
      addToTotal(categories, key, label, spending, refund);
      addToTotal(monthly, JSON.stringify([month, key]), label, spending, refund);
    }
    // Count each transaction once in the combined total, even if categories overlap.
    addToTotal(combined, month, month, spending, refund);
    const merchantKey = JSON.stringify([merchant, classification]);
    addToTotal(merchants, merchantKey, row.merchant || row.description, spending, refund);
    merchants.get(merchantKey).categories = [...labels.values()];
    transactionAudit.push({ ...audit, categories: [...labels.values()], amount: formatCents(cents), netSpending: formatCents(spending), status });
  }
  const unresolved = exceptions.some((entry) => entry.reason !== "duplicate_source_record" && entry.reason !== "duplicate_transaction_reference");
  const calendar = verifiedMonths(periods, transactions.filter((row) => row && typeof row === "object"),
    coverageComplete && !unresolved && !currencyUnverified, documentIds);
  const months = [...new Set([...combined.keys(), ...calendar.complete, ...calendar.incomplete])].sort();
  const categoryTotals = [...categories.entries()].map(([key, total]) => {
    const complete = calendar.complete.map((month) => ({ month, cents: monthly.get(JSON.stringify([month, key]))?.cents ?? 0n }));
    const sum = complete.reduce((value, month) => value + month.cents, 0n);
    const sorted = [...complete].sort((a, b) => a.cents < b.cents ? -1 : a.cents > b.cents ? 1 : a.month.localeCompare(b.month));
    return { ...totalView(total), averageCompleteMonth: averageCents(sum, complete.length),
      projectedAnnual: averageCents(sum * 12n, complete.length),
      lowestCompleteMonth: sorted.length ? { month: sorted[0].month, amount: formatCents(sorted[0].cents) } : null,
      highestCompleteMonth: sorted.length ? { month: sorted.at(-1).month, amount: formatCents(sorted.at(-1).cents) } : null };
  });
  return { method: "signed integer cents; combined spending is a transaction union", reviewed, excluded,
    coverageComplete, currency, currencyUnverified, provisional: !coverageComplete || unresolved || currencyUnverified,
    calendar, categories: categoryTotals,
    monthly: months.map((month) => ({ month, complete: calendar.complete.includes(month),
      categories: [...categories].map(([key, total]) => ({ label: total.label,
        amount: monthly.has(JSON.stringify([month, key])) ? formatCents(monthly.get(JSON.stringify([month, key])).cents)
          : calendar.complete.includes(month) ? "0.00" : null })),
      combined: combined.has(month) ? formatCents(combined.get(month).cents) : calendar.complete.includes(month) ? "0.00" : null })),
    combined: formatCents([...combined.values()].reduce((sum, row) => sum + row.cents, 0n)),
    merchants: [...merchants.values()].map((row) => ({ ...totalView(row), categories: row.categories })), transactionAudit, exceptions };
}

// For a detailed transaction audit the tables are constructed from the same integer-cent ledger.
// This avoids both final-context overflow and a model accidentally rewriting verified arithmetic.
function renderCalculationReport(calculation, { inventory = [], coverage, omissions = [] } = {}) {
  const cell = (value) => String(value ?? "Unavailable").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const money = (value) => value === null || value === undefined ? "Unavailable" : `${calculation.currency || "Currency units"} ${value}`;
  const table = (headings, rows) => [headings, headings.map(() => "---"), ...rows].map((row) => `| ${row.map(cell).join(" | ")} |`).join("\n");
  const references = new Map(inventory.map((doc, index) => [doc.id, doc.reference || `D${index + 1}`]));
  const reference = (row) => references.has(row.documentId) && Number.isInteger(row.page) ? `[${references.get(row.documentId)}:p${row.page}]` : "Unavailable";
  const labels = calculation.categories.map((row) => row.label);
  const unknownNativeCoverage = inventory.reduce((sum, doc) => sum + (doc.unknownTruncationPages || 0), 0);
  const introduction = `Reviewed ${calculation.reviewed} extracted transaction records. ${coverage?.processedPages ?? 0} of ${coverage?.sourcePages ?? 0} source pages were processed. ${calculation.provisional ? "Totals are provisional because coverage, currency or validation has unresolved exceptions." : "Totals are reconciled to the included extracted records."} Processing every page does not independently verify that the model extracted every row, or that debit/credit direction and currency are correct. ${calculation.currencyUnverified ? "Currency was unspecified for some included records. " : ""}${unknownNativeCoverage ? `Native-text truncation was not recorded for ${unknownNativeCoverage} saved pages.` : ""}`;
  return [introduction,
    "## Monthly spending summary", table(["Month", ...labels, "Combined", "Coverage"], calculation.monthly.map((row) => [row.month,
      ...labels.map((label) => money(row.categories.find((entry) => entry.label === label)?.amount)), money(row.combined), row.complete ? "Complete" : "Incomplete or unverified"])),
    "## Spending statistics", table(["Category", "Total", "Purchases", "Credits", "Average net per purchase", "Avg. complete month", "Projected annual", "Highest complete month", "Lowest complete month"], calculation.categories.map((row) => [row.label, money(row.amount), row.purchaseCount, row.creditCount, money(row.averageNetPerPurchase), money(row.averageCompleteMonth), money(row.projectedAnnual), row.highestCompleteMonth?.month || "Unavailable", row.lowestCompleteMonth?.month || "Unavailable"])),
    `Combined spending (each included transaction counted once): **${money(calculation.combined)}**.`,
    "## Merchant breakdown", table(["Merchant", "Categories", "Transactions", "Total spent"], calculation.merchants.map((row) => [row.label, row.categories.join(", "), row.transactionCount, money(row.amount)])),
    "## Transaction audit", table(["Date", "Original description", "Merchant", "Categories", "Net spending", "Source"], calculation.transactionAudit.map((row) => [row.date, row.description, row.merchant, row.categories.join(", "), money(row.netSpending), reference(row)])),
    "## Exceptions and coverage", calculation.calendar.verified ? `Incomplete or missing calendar months: ${calculation.calendar.incomplete.join(", ") || "None"}.` : "Complete calendar-month coverage could not be established. Monthly averages and annual projections require verified complete months.",
    omissions.length ? table(["Document", "Unprocessed pages"], omissions.map((row) => [references.get(row.documentId) || "Unknown", row.pages.join(", ")])) : "No batch-level page omissions were recorded.",
    calculation.exceptions.length ? table(["Date", "Description", "Reason", "Source"], calculation.exceptions.map((row) => [row.date, row.description, row.reason.replaceAll("_", " "), reference(row)])) : "No extracted transaction exceptions were recorded.",
  ].join("\n\n");
}

module.exports = { calculateDocumentEvidence, renderCalculationReport };
