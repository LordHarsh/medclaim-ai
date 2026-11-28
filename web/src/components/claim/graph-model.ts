/**
 * Turns a recorded trace into something the pipeline graph can draw.
 *
 * The worker stores the graph itself in the trace (`trace.graph`, read off the compiled LangGraph), the nodes that
 * ran in order (`trace.path`) and a duration per step. Nothing about the shape of the pipeline is written here:
 * if the worker gains a node or a branch, the drawing follows.
 */
import { OUTCOME, asDict, asList, num, outcomeOf, rulesOf, str, stepsOf, type AgentStep, type ClaimLike, type Dict, type Step, type StepState } from "./model";

export interface GraphNode {
  id: string;
  /** The claim step this node writes, when it is one of the agents. The two closing nodes have none. */
  step: AgentStep | null;
  critical: boolean;
  reads: string[];
  writes: string[];
  /** 0 is the main line. A node only reached by a branch sits on lane 1, under the node it branches from. */
  lane: number;
  col: number;
  /** The node this one hangs off, for nodes on a branch. */
  from: string | null;
}

export interface PipelineShape {
  nodes: GraphNode[];
  /** Node ids in the order they ran, ending with the closing node. */
  path: string[];
}

export type NodeState = StepState | "stopped";

const START = "__start__";
const END = "__end__";

/** Null for traces written before the worker recorded its graph. Callers fall back to the plain track. */
export function shapeOf(trace: unknown): PipelineShape | null {
  const t = asDict(trace);
  const g = asDict(t.graph);
  const rawNodes = asList(g.nodes);
  const edges = asList(g.edges).map((e) => ({ from: str(e.from), to: str(e.to) }));
  if (rawNodes.length === 0 || edges.length === 0) return null;

  const next = (id: string) => edges.filter((e) => e.from === id && e.to !== END).map((e) => e.to);
  const depth = (id: string, seen: string[] = []): number =>
    seen.includes(id) ? 0 : 1 + Math.max(0, ...next(id).map((n) => depth(n, [...seen, id])));

  // The main line follows, at every fork, the way with the most nodes still ahead.
  const main: string[] = [];
  let at = next(START)[0];
  while (at && !main.includes(at)) {
    main.push(at);
    at = next(at).sort((a, b) => depth(b) - depth(a))[0];
  }

  const place = new Map<string, { lane: number; col: number; from: string | null }>();
  main.forEach((id, col) => place.set(id, { lane: 0, col, from: null }));
  main.forEach((id, col) => {
    for (const n of next(id)) if (!place.has(n)) place.set(n, { lane: 1, col: col + 1, from: id });
  });

  const nodes = rawNodes.flatMap((n): GraphNode[] => {
    const p = place.get(str(n.id));
    if (!p) return [];
    return [
      {
        id: str(n.id),
        step: (n.step ? str(n.step) : null) as AgentStep | null,
        critical: n.critical === true,
        reads: Array.isArray(n.reads) ? n.reads.map(str) : [],
        writes: Array.isArray(n.writes) ? n.writes.map(str) : [],
        ...p,
      },
    ];
  });

  const path = Array.isArray(t.path) ? t.path.map(str) : [];
  return { nodes, path };
}

/**
 * The state of every node, given how far the five agents have got (`states`, in agent order) and whether the run
 * has reached its end. A node off the path taken shows as skipped once the fork that leads to it has been passed.
 */
export function nodeStates(shape: PipelineShape, agents: readonly AgentStep[], states: StepState[], ended: boolean): Record<string, NodeState> {
  const out: Record<string, NodeState> = {};
  const stateOf = (step: AgentStep) => states[agents.indexOf(step)] ?? "waiting";
  const settled = (s: NodeState) => s !== "waiting" && s !== "running";
  const closing = shape.path[shape.path.length - 1];

  const ran = shape.nodes.filter((n) => shape.path.includes(n.id));
  for (const n of ran) {
    if (n.step) out[n.id] = stateOf(n.step);
    else out[n.id] = n.id === closing && ended ? (n.lane === 0 ? "done" : "stopped") : "waiting";
  }

  // The rest never ran. Each turns to skipped once the run has passed the point where it went another way.
  const lastAgent = shape.path[shape.path.length - 2];
  for (const n of shape.nodes) {
    if (out[n.id]) continue;
    const fork = n.lane === 1 ? n.from : lastAgent;
    out[n.id] = fork && settled(out[fork] ?? "waiting") ? "skipped" : "waiting";
  }
  return out;
}

const STOP_REASON: Record<string, string> = {
  WRONG_DOCUMENTS: "Wrong documents",
  UNREADABLE_DOCUMENT: "Can't be read",
  PATIENT_MISMATCH: "Different patients",
};

const rupees = (v: number) => `₹${Math.round(v).toLocaleString("en-IN")}`;

/** What a node concluded, in a few words, taken from what it wrote to the trace. */
export function noteOf(node: GraphNode, claim: ClaimLike): string {
  const steps = stepsOf(claim.trace_json);
  if (!node.step) {
    const o = outcomeOf(claim);
    if (o === "approved" || o === "partial") return `${OUTCOME[o].label}, ${rupees(claim.approved_amount ?? 0)}`;
    return OUTCOME[o].label;
  }
  const step = steps.find((s) => s.step_name === node.step);
  if (!step) return "";
  if (step.status === "DEGRADED") return "Failed, carried on without it";
  const d = asDict(step.details);

  switch (node.step) {
    case "DOCUMENT_VERIFICATION": {
      if (d.should_stop_early === true) return STOP_REASON[str(d.early_stop_reason)] ?? "Documents not accepted";
      const count = asList(d.documents).length;
      return `${count} document${count === 1 ? "" : "s"} OK`;
    }
    case "DOCUMENT_EXTRACTION": {
      const total = num(asDict(d.hospital_bill).total) ?? num(asDict(d.pharmacy_bill).total);
      const diagnosis = asDict(d.prescription).diagnosis;
      const first = Array.isArray(diagnosis) && diagnosis.length > 0 ? titled(str(diagnosis[0])) : "";
      if (first && total !== null) return `${first}, bill ${rupees(total)}`;
      return first || (total !== null ? `Bill ${rupees(total)}` : "Read");
    }
    case "POLICY_ENGINE": {
      const failed = rulesOf(d).find((r) => r.state === "fail");
      if (failed) return `Stopped by: ${failed.short.toLowerCase()}`;
      const amount = num(d.approved_amount);
      return amount !== null ? `Covers ${rupees(amount)}` : "Rules passed";
    }
    case "FRAUD_DETECTION": {
      const score = num(d.fraud_score) ?? 0;
      return d.requires_manual_review === true ? `Score ${score.toFixed(2)}, needs a person` : `Score ${score.toFixed(2)}, clear`;
    }
    case "FINAL_DECISION": {
      const confidence = num(d.confidence_score);
      const word = OUTCOME[outcomeOf({ status: "COMPLETED", decision: str(d.decision) || null })].label;
      return confidence !== null ? `${word}, ${Math.round(confidence * 100)}% sure` : word;
    }
  }
  return "";
}

const titled = (s: string) => s.toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

/** Plain names for the pieces of state the agents pass along. */
const STATE_LABEL: Record<string, string> = {
  documents: "the uploaded files",
  category: "claim category",
  member: "member record",
  policy: "policy terms",
  claimed_amount: "amount claimed",
  treatment_date: "treatment date",
  ytd_approved_total: "paid so far this year",
  claim_history: "the member's earlier claims",
  doc_verification: "the document check",
  extracted_data: "what was read off the documents",
  policy_evaluation: "the policy result",
  fraud_evaluation: "the fraud result",
  degraded_steps: "which steps failed",
  final_decision: "the decision",
};

export const stateLabel = (key: string) => STATE_LABEL[key] ?? key.replace(/_/g, " ");

export function stepOfNode(node: GraphNode, claim: ClaimLike): Step | undefined {
  return node.step ? stepsOf(claim.trace_json).find((s) => s.step_name === node.step) : undefined;
}

/** The ten policy rules as pass, fail or not run, for the row of dots under the policy node. */
export function ruleDots(node: GraphNode, claim: ClaimLike): ("pass" | "fail" | "not-run")[] {
  if (node.step !== "POLICY_ENGINE") return [];
  const d: Dict = asDict(stepOfNode(node, claim)?.details);
  return asList(d.rule_evaluations).length > 0 ? rulesOf(d).map((r) => r.state) : [];
}
