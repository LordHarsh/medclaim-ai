"use client";

/**
 * The pipeline drawn as the graph the worker ran: one node per agent, the fork after the document check, and the
 * node the run ended on. Shape, order and timings all come from the trace (see graph-model.ts).
 */
import { useState } from "react";
import { CornerDownRight, Flag, Minus, TriangleAlert, Undo2 } from "lucide-react";
import { cx, duration, titleCase } from "@/components/ui";
import { AGENT_STEPS, OUTCOME, outcomeOf, type AgentStep, type ClaimLike, type StepState } from "./model";
import { nodeStates, noteOf, ruleDots, shapeOf, stateLabel, stepOfNode, type GraphNode, type NodeState, type PipelineShape } from "./graph-model";
import { STEP_ICON } from "./pieces";

const CLOSING_NAME: Record<string, string> = { persist_result: "Verdict", persist_early_stop: "Sent back" };

const nameOf = (n: GraphNode) => (n.step ? (AGENT_STEPS.find((a) => a.step === n.step)?.name ?? titleCase(n.step)) : (CLOSING_NAME[n.id] ?? titleCase(n.id)));

const STATE_WORD: Record<NodeState, string> = {
  waiting: "waiting",
  running: "running",
  done: "done",
  issue: "stopped here",
  failed: "failed",
  skipped: "did not run",
  stopped: "ended here",
};

const RING: Record<NodeState, string> = {
  waiting: "border-line-strong bg-surface text-ink-3",
  running: "border-wait bg-wait-soft text-wait",
  done: "border-ink bg-ink text-white",
  issue: "border-stop bg-stop-soft text-stop",
  failed: "border-bad bg-bad-soft text-bad",
  skipped: "border-dashed border-line-strong bg-surface text-ink-3",
  stopped: "border-stop bg-stop-soft text-stop",
};

const settled = (s: NodeState) => s !== "waiting" && s !== "running";

export interface PipelineGraphProps {
  claim: ClaimLike;
  /** How far each of the five agents has got, in agent order. A replay feeds these in one at a time. */
  states: StepState[];
  /** True once the run has reached its last node. */
  ended: boolean;
  selected?: AgentStep | null;
  onSelect?: (step: AgentStep) => void;
}

export function PipelineGraph({ claim, states, ended, selected, onSelect }: PipelineGraphProps) {
  const shape = shapeOf(claim.trace_json);
  const [open, setOpen] = useState<string | null>(null);
  if (!shape) return null;

  const agents = AGENT_STEPS.map((a) => a.step);
  const state = nodeStates(shape, agents, states, ended);
  const main = shape.nodes.filter((n) => n.lane === 0).sort((a, b) => a.col - b.col);
  const branches = shape.nodes.filter((n) => n.lane === 1);
  const pick = (n: GraphNode) => {
    setOpen(n.id);
    if (n.step) onSelect?.(n.step);
  };
  // The strip under the graph is for a node the reader picked. When the replay moves on to another agent it closes.
  const picked = shape.nodes.find((n) => n.id === open);
  const openNode = picked && (!picked.step || !selected || picked.step === selected) ? picked : undefined;
  const lit = openNode?.id ?? shape.nodes.find((n) => selected && n.step === selected)?.id ?? null;
  const common = { claim, state, pick, openId: lit };

  return (
    <div>
      <ol
        className="hidden gap-x-3 gap-y-4 md:grid"
        style={{ gridTemplateColumns: `repeat(${main.length}, minmax(0, 1fr))` }}
        aria-label="The steps this claim went through"
      >
        {main.map((n, i) => (
          <li key={n.id} className="relative flex flex-col items-center" style={{ gridColumn: i + 1, gridRow: 1 }}>
            {i > 0 && <Wire kind={wire(state[main[i - 1].id], state[n.id])} className="absolute right-[calc(50%+26px)] top-[21px] h-0.5 w-[calc(100%-40px)]" />}
            <NodeButton node={n} {...common} />
            {branches.some((b) => b.from === n.id) && (
              <Wire kind={wire(state[n.id], state[branches.find((b) => b.from === n.id)!.id])} vertical className="mt-2 min-h-3 w-0.5 flex-1" />
            )}
          </li>
        ))}
        {branches.map((n) => {
          const kind = wire(state[n.from ?? ""] ?? "waiting", state[n.id]);
          return (
            <li key={n.id} className="relative flex flex-col items-center" style={{ gridColumn: n.col + 1, gridRow: 2 }}>
              <span
                aria-hidden="true"
                className={cx(
                  "absolute -top-4 left-[calc(-50%-13px)] h-[38px] w-[calc(100%-13px)] rounded-bl-xl border-b-2 border-l-2",
                  kind === "taken" ? "border-ink" : kind === "closed" ? "border-dashed border-line-strong" : "border-line-strong",
                )}
              />
              <NodeButton node={n} {...common} />
            </li>
          );
        })}
      </ol>

      <ol className="md:hidden" aria-label="The steps this claim went through">
        {main.map((n, i) => (
          <li key={n.id}>
            {i > 0 && <Wire kind={wire(state[main[i - 1].id], state[n.id])} vertical className="ml-[21px] h-4 w-0.5" />}
            <NodeButton node={n} {...common} row />
            {branches
              .filter((b) => b.from === n.id)
              .map((b) => (
                <div key={b.id} className="ml-[21px] flex items-start gap-1 pt-2">
                  <CornerDownRight className={cx("mt-2.5 h-4 w-4 shrink-0", state[b.id] === "stopped" ? "text-stop" : "text-line-strong")} aria-hidden="true" />
                  <NodeButton node={b} {...common} row />
                </div>
              ))}
          </li>
        ))}
      </ol>

      {openNode && settled(state[openNode.id]) && <NodeFacts node={openNode} state={state[openNode.id]} shape={shape} />}
    </div>
  );
}

type WireKind = "idle" | "taken" | "closed";

/** An edge is taken once the node at its far end has started, and closed once that node is known to be skipped. */
function wire(from: NodeState, to: NodeState): WireKind {
  if (to === "skipped") return "closed";
  if (settled(from) && to !== "waiting") return "taken";
  return "idle";
}

function Wire({ kind, vertical = false, className }: { kind: WireKind; vertical?: boolean; className?: string }) {
  if (kind === "closed") {
    return <span aria-hidden="true" className={cx(className, "block border-dashed border-line-strong bg-transparent", vertical ? "border-l-2" : "border-t-2")} />;
  }
  return (
    <span aria-hidden="true" className={cx(className, "block overflow-hidden rounded-full bg-line-strong")}>
      {kind === "taken" && <span className={cx("block h-full w-full bg-ink motion-reduce:animate-none", vertical ? "origin-top" : "origin-left animate-fill")} />}
    </span>
  );
}

function NodeButton({
  node,
  claim,
  state,
  pick,
  openId,
  row = false,
}: {
  node: GraphNode;
  claim: ClaimLike;
  state: Record<string, NodeState>;
  pick: (n: GraphNode) => void;
  openId: string | null;
  row?: boolean;
}) {
  const s = state[node.id];
  const shown = settled(s);
  const outcome = OUTCOME[outcomeOf(claim)];
  const closing = !node.step;
  const step = stepOfNode(node, claim);
  const dots = shown && s !== "skipped" ? ruleDots(node, claim) : [];
  const note = s === "skipped" ? "Did not run" : shown ? noteOf(node, claim) : s === "running" ? "Working" : "";

  let Icon: React.ComponentType<{ className?: string; strokeWidth?: number }> = node.step ? STEP_ICON[node.step] : Flag;
  if (closing && node.lane === 1) Icon = Undo2;
  if (s === "issue" || s === "failed") Icon = TriangleAlert;
  if (s === "skipped") Icon = Minus;

  return (
    <button
      type="button"
      onClick={() => pick(node)}
      disabled={!shown}
      aria-pressed={openId === node.id}
      aria-label={`${nameOf(node)}: ${step?.status === "DEGRADED" ? "failed, run carried on" : STATE_WORD[s]}${note && shown ? `. ${note}` : ""}`}
      className={cx(
        "group rounded-ctl disabled:cursor-default",
        row ? "flex w-full items-start gap-3 text-left" : "flex w-full flex-col items-center text-center",
        s === "skipped" && "opacity-60",
      )}
    >
      <span
        className={cx(
          "relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 transition-colors",
          closing && (s === "done" || s === "stopped") ? cx(outcome.soft, outcome.text, outcome.ring) : RING[s],
          openId === node.id && "ring-2 ring-ink ring-offset-2 ring-offset-surface",
        )}
      >
        {s === "running" && <span className="absolute inset-0 animate-ping rounded-full border-2 border-wait motion-reduce:hidden" aria-hidden="true" />}
        <Icon className="h-[18px] w-[18px]" strokeWidth={2.2} />
      </span>
      <span className={cx("min-w-0", row ? "pt-0.5" : "mt-2 w-full")}>
        <span className={cx("block text-[13px] font-medium leading-tight", s === "waiting" ? "text-ink-3" : "text-ink")}>{nameOf(node)}</span>
        <span
          className={cx(
            "mt-0.5 block min-h-[16px] text-[12px] leading-snug",
            closing && shown && s !== "skipped" ? outcome.text : s === "issue" || s === "stopped" ? "text-stop" : "text-ink-3",
          )}
        >
          {note}
        </span>
        {dots.length > 0 && (
          <span className={cx("mt-1.5 flex gap-[3px]", !row && "justify-center")} aria-hidden="true">
            {dots.map((d, i) => (
              <span key={i} className={cx("h-1.5 w-1.5 rounded-full", d === "pass" ? "bg-ok" : d === "fail" ? "bg-bad" : "bg-line-strong")} />
            ))}
          </span>
        )}
        {shown && typeof step?.duration_ms === "number" && step.duration_ms > 0 && <span className="mt-1 block text-[11px] tabular-nums text-ink-3">{duration(step.duration_ms)}</span>}
      </span>
    </button>
  );
}

/** One line under the graph for the selected node: what it was given, what it handed on, and what a failure would do. */
function NodeFacts({ node, state, shape }: { node: GraphNode; state: NodeState; shape: PipelineShape }) {
  const closing = shape.nodes.find((n) => n.id === shape.path[shape.path.length - 1]);
  let body: React.ReactNode;
  if (state === "skipped") {
    body = <>Did not run. This claim ended at &ldquo;{closing ? nameOf(closing) : "an earlier step"}&rdquo;.</>;
  } else if (!node.step) {
    body = node.lane === 0 ? <>The decision is saved and the member is told. End of the run.</> : <>The claim goes back to the member with what to fix. No decision is made.</>;
  } else {
    body = (
      <>
        <b className="font-medium text-ink">Given</b> {node.reads.map(stateLabel).join(", ")}. <b className="font-medium text-ink">Hands on</b>{" "}
        {node.writes.map(stateLabel).join(", ")}.{" "}
        {node.critical ? "If this step fails the claim fails and is retried." : "If this step fails the run carries on, with lower confidence."}
      </>
    );
  }
  return (
    <p key={node.id} className="mt-4 animate-rise rounded-ctl bg-sunken px-3.5 py-2.5 text-[13px] leading-relaxed text-ink-2 motion-reduce:animate-none">
      {body}
    </p>
  );
}
