/**
 * The six evaluation cases shown on the public pages, with made-up names.
 *
 * Amounts, dates, categories and expected results are the same as in app/admin/eval/test-data.ts. The policy id,
 * the hospitals and the file names are replaced. This is a separate list, not an import, because the test runner
 * needs the original names and storage keys, and importing them here would ship them to every visitor of /demo.
 */
import type { TestCase } from "@/app/admin/eval/test-data";

export type DemoCase = Omit<TestCase, "documents"> & {
  /** File names under /public/demo-docs/<case_id>/. */
  documents: string[];
};

const policy_id = "SAMPLE_POLICY_2024";

export const DEMO_CASES: DemoCase[] = [
  {
    case_id: "TC001",
    case_name: "Wrong Document Uploaded",
    description: "Member submits two prescriptions for a consultation claim that requires a prescription and a hospital bill.",
    input: { member_id: "EMP001", policy_id, claim_category: "CONSULTATION", treatment_date: "2024-11-01", claimed_amount: 1500 },
    expected: { decision: null, early_stop: true },
    documents: ["prescription_a.jpg", "prescription_b.jpg"],
  },
  {
    case_id: "TC004",
    case_name: "Clean Consultation: Full Approval",
    description: "Complete, valid consultation claim with correct documents, valid member, covered treatment, within all limits.",
    input: { member_id: "EMP001", policy_id, claim_category: "CONSULTATION", treatment_date: "2024-11-01", claimed_amount: 1500 },
    expected: { decision: "APPROVED", approved_amount: 1350, confidence_above: 0.85, notes: "10% co-pay applied on consultation category" },
    documents: ["hospital_bill_tc004.jpg", "prescription_tc004.jpg"],
  },
  {
    case_id: "TC005",
    case_name: "Waiting Period: Diabetes",
    description: "Member joined 2024-09-01. Claims for diabetes treatment on 2024-10-15, within the 90-day waiting period.",
    input: { member_id: "EMP005", policy_id, claim_category: "CONSULTATION", treatment_date: "2024-10-15", claimed_amount: 3000 },
    expected: { decision: "REJECTED", rejection_reasons: ["WAITING_PERIOD"] },
    documents: ["hospital_bill_tc005.jpg", "prescription_tc005.jpg"],
  },
  {
    case_id: "TC006",
    case_name: "Dental Partial Approval: Cosmetic Exclusion",
    description: "Bill includes root canal (covered) and teeth whitening (cosmetic, excluded).",
    input: { member_id: "EMP002", policy_id, claim_category: "DENTAL", treatment_date: "2024-10-15", claimed_amount: 12000 },
    expected: { decision: "PARTIAL", approved_amount: 8000 },
    documents: ["dental_bill.jpg"],
  },
  {
    case_id: "TC009",
    case_name: "Fraud Signal: Multiple Same-Day Claims",
    description: "Member EMP008 has already submitted 3 claims today. This is the 4th claim from the same member on the same day.",
    input: { member_id: "EMP008", policy_id, claim_category: "CONSULTATION", treatment_date: "2024-10-30", claimed_amount: 4800 },
    expected: { decision: "MANUAL_REVIEW" },
    documents: ["hospital_bill_tc009.jpg", "prescription_tc009.jpg"],
  },
  {
    case_id: "TC010",
    case_name: "Network Hospital: Discount Applied",
    description: "Valid claim at a network hospital. Network discount must be applied before co-pay.",
    input: { member_id: "EMP010", policy_id, claim_category: "CONSULTATION", treatment_date: "2024-11-03", claimed_amount: 4500, hospital_name: "Orrinvale Hospital" },
    expected: {
      decision: "APPROVED",
      approved_amount: 3240,
      notes: "Network discount (20%) applied first on 4,500 = 3,600. Co-pay (10%) on 3,600 = 360 deducted. Final: 3,240.",
    },
    documents: ["hospital_bill_tc010.jpg", "prescription_tc010.jpg"],
  },
];
