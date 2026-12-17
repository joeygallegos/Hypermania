const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateDocumentEvidence, renderCalculationReport } = require("../document-calculations");

const task = `Calculate spending.\n| Month | Dutch Bros | All Coffee | Fast Food | Combined Total |\n- Dutch Bros is a subset of All Coffee.\n- Coffee and Fast Food must not overlap.`;

function row(overrides = {}) {
  return { documentId: "doc1", page: 1, sourceStart: 0, sourceEnd: 18, date: "2026-01-15",
    description: "Dutch purchase", merchant: "Dutch Bros", account: "masked-account", quote: "Dutch purchase 5.25",
    amount: "-5.25", currency: "USD", status: "posted", categories: ["Dutch Bros"], ...overrides };
}

test("exact financial totals preserve subset and union semantics, refunds, exclusions and source duplicates", () => {
  const rows = [row(), row(),
    row({ sourceStart: 20, sourceEnd: 42, merchant: "Another Coffee", description: "Another Coffee", amount: "-4.10", categories: ["Coffee"] }),
    row({ sourceStart: 45, sourceEnd: 60, amount: "2.00", status: "refund" }),
    row({ sourceStart: 61, sourceEnd: 80, merchant: "Fast Restaurant", description: "Fast Restaurant", amount: "-10.01", categories: ["Fast Food"] }),
    row({ sourceStart: 81, sourceEnd: 99, amount: "-99.99", status: "pending" }),
    row({ sourceStart: 100, sourceEnd: 120, amount: "-88.00", categories: ["Coffee", "Fast Food"] }),
    row({ sourceStart: 121, sourceEnd: 145, amount: "-3.00", status: "unknown" })];
  const result = calculateDocumentEvidence(task, rows, { coverageComplete: true,
    periods: [{ documentId: "doc1", account: "masked-account", start: "2026-01-01", end: "2026-01-31" }] });
  const values = Object.fromEntries(result.categories.map((category) => [category.label, category.amount]));
  assert.deepEqual(values, { "Dutch Bros": "3.25", "All Coffee": "7.35", "Fast Food": "10.01" });
  assert.equal(result.combined, "17.36");
  assert.equal(result.transactionAudit.length, 4);
  assert.deepEqual(result.calendar.complete, []);
  assert.ok(result.exceptions.some((exception) => exception.reason === "duplicate_source_record"));
  assert.ok(result.exceptions.some((exception) => exception.reason === "mutually_exclusive_categories"));
  assert.ok(result.provisional);
  const report = renderCalculationReport(result, { inventory: [{ id: "doc1", reference: "D1" }],
    coverage: { processedPages: 1, sourcePages: 1 } });
  assert.match(report, /USD 17\.36/);
  assert.match(report, /\[D1:p1\]/);
  assert.match(report, /provisional/);
});

test("missing and unverified months never become zero-spend months or annual projections", () => {
  const january = row();
  const march = row({ documentId: "doc3", date: "2026-03-15", amount: "-1.00" });
  const periods = [
    { documentId: "doc1", account: "masked-account", start: "2026-01-01", end: "2026-01-31" },
    { documentId: "doc3", account: "masked-account", start: "2026-03-01", end: "2026-03-31" },
  ];
  const result = calculateDocumentEvidence(task, [january, march], { periods, coverageComplete: true });
  assert.deepEqual(result.calendar.complete, ["2026-01", "2026-03"]);
  assert.deepEqual(result.calendar.incomplete, ["2026-02"]);
  assert.equal(result.monthly.find((entry) => entry.month === "2026-02").combined, null);
  const incomplete = calculateDocumentEvidence(task, [january, march], { periods, coverageComplete: false });
  assert.equal(incomplete.calendar.verified, false);
  assert.ok(incomplete.categories.every((category) => category.projectedAnnual === null));
});

test("ambiguous rows, omitted statement periods and conflicting currencies prevent verified projections", () => {
  const example = calculateDocumentEvidence(task, [row({ ambiguous: true }), row({ sourceStart: 22, sourceEnd: 50, currency: "EUR" })],
    { coverageComplete: true, documentIds: ["doc1", "doc2"], periods: [{ documentId: "doc1", account: "masked-account", start: "2026-01-01", end: "2026-01-31" }] });
  assert.equal(example.transactionAudit.length, 0);
  assert.ok(example.exceptions.some((entry) => entry.reason === "ambiguous_merchant"));
  assert.ok(example.exceptions.some((entry) => entry.reason === "mixed_or_unresolved_currency"));
  assert.equal(example.calendar.verified, false);
  const omitted = calculateDocumentEvidence(task, [row()], { coverageComplete: true, documentIds: ["doc1", "doc2"],
    periods: [{ documentId: "doc1", account: "masked-account", start: "2026-01-01", end: "2026-01-31" }] });
  assert.equal(omitted.calendar.verified, false);
});
