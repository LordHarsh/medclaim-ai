import time

import logfire
from langgraph.graph import END, StateGraph

from agents.doc_extraction import run_doc_extraction
from agents.doc_verification import run_doc_verification
from agents.final_decision import run_final_decision
from agents.fraud_detection import run_fraud_detection
from agents.policy_engine import run_policy_engine
from core.db import persist_early_stop, persist_final_result, update_claim_status, update_document_verification
from core.state import ClaimState

_STEP_DB_NAMES: dict[str, str] = {
    "doc_verify": "DOCUMENT_VERIFICATION",
    "doc_extract": "DOCUMENT_EXTRACTION",
    "policy_engine": "POLICY_ENGINE",
    "fraud_detection": "FRAUD_DETECTION",
    "final_decision": "FINAL_DECISION",
}

# A failure here stops the run. Every other agent degrades instead.
_CRITICAL_NODES = {"doc_verify"}

# What each agent takes from the state and what it adds to it. Stored with the trace,
# so a screen can draw a run without knowing this file.
_NODE_IO: dict[str, dict] = {
    "doc_verify": {"reads": ["documents", "category", "member", "policy"], "writes": ["doc_verification"]},
    "doc_extract": {"reads": ["documents", "doc_verification"], "writes": ["extracted_data"]},
    "policy_engine": {
        "reads": ["extracted_data", "member", "policy", "claimed_amount", "treatment_date", "ytd_approved_total"],
        "writes": ["policy_evaluation"],
    },
    "fraud_detection": {
        "reads": ["claim_history", "extracted_data", "doc_verification", "claimed_amount", "treatment_date"],
        "writes": ["fraud_evaluation"],
    },
    "final_decision": {
        "reads": ["policy_evaluation", "fraud_evaluation", "extracted_data", "doc_verification", "degraded_steps"],
        "writes": ["final_decision"],
    },
}

_DEGRADATION_DEFAULTS: dict[str, dict] = {
    "doc_extract": {
        "extracted_data": {
            "prescription": None,
            "hospital_bill": None,
            "lab_report": None,
            "pharmacy_bill": None,
            "extraction_confidence": 0.3,
        },
        "current_step": "DOCUMENT_EXTRACTION",
    },
    "policy_engine": {
        "policy_evaluation": {
            "eligible": True,
            "decision_suggestion": "MANUAL_REVIEW",
            "approved_amount": None,
            "rejection_reasons": [],
            "calculation_breakdown": None,
            "rule_evaluations": [],
            "line_item_decisions": None,
            "warnings": ["Policy engine failed, routing to manual review"],
        },
        "current_step": "POLICY_ENGINE",
    },
    "fraud_detection": {
        "fraud_evaluation": {
            "fraud_score": 0.0,
            "risk_level": "LOW",
            "requires_manual_review": False,
            "signals": [],
        },
        "current_step": "FRAUD_DETECTION",
    },
    "final_decision": {
        "final_decision": {
            "decision": "MANUAL_REVIEW",
            "approved_amount": None,
            "confidence_score": 0.5,
            "rejection_reasons": [],
            "user_message": "Your claim is being reviewed by our team.",
            "ops_summary": "Final decision agent failed. Routed to manual review.",
            "calculation_breakdown": None,
            "recommendations": ["Manual review required due to system error"],
        },
        "confidence_score": 0.5,
        "current_step": "FINAL_DECISION",
    },
}


class PipelineNode:
    """
    Wraps an agent function with DB status tracking, timing, and error handling.
    CRITICAL nodes re-raise on failure (SQS retries).
    DEGRADABLE nodes catch errors, reduce confidence, and return safe defaults.
    """

    def __init__(self, func, step_name: str, is_critical: bool):
        self.func = func
        self.step_name = step_name
        self.is_critical = is_critical
        self.db_step = _STEP_DB_NAMES.get(step_name, step_name.upper())

    def __call__(self, state: ClaimState) -> dict:
        claim_id = state.get("claim_id")

        try:
            update_claim_status(claim_id, "PROCESSING", self.db_step)
        except Exception as db_err:
            logfire.warning(
                "pipeline.db_status_update_failed",
                claim_id=claim_id,
                step_name=self.step_name,
                error=str(db_err),
            )

        start_time = time.time()
        try:
            result = self.func(state)
            duration_ms = int((time.time() - start_time) * 1000)
            logfire.info(
                "pipeline.step.completed",
                claim_id=claim_id,
                step_name=self.step_name,
                duration_ms=duration_ms,
            )
            return {**result, "step_runs": self._with_run(state, duration_ms, "completed")}
        except Exception as e:
            duration_ms = int((time.time() - start_time) * 1000)
            logfire.error(
                "pipeline.step.failed",
                claim_id=claim_id,
                step_name=self.step_name,
                duration_ms=duration_ms,
                error=str(e),
                _exc_info=True,
            )

            if self.is_critical:
                raise

            degraded = list(state.get("degraded_steps", []))
            degraded.append(self.step_name)
            default = dict(_DEGRADATION_DEFAULTS.get(self.step_name, {}))
            default["degraded_steps"] = degraded
            default["confidence_score"] = state.get("confidence_score", 0.95) - 0.15
            default["step_runs"] = self._with_run(state, duration_ms, "degraded", f"{type(e).__name__}: {str(e)[:200]}")
            return default

    def _with_run(self, state: ClaimState, duration_ms: int, outcome: str, error: str | None = None) -> list:
        run = {"node": self.step_name, "duration_ms": duration_ms, "outcome": outcome}
        if error:
            run["error"] = error
        return [*(state.get("step_runs") or []), run]


def persist_result_node(state: ClaimState) -> dict:
    """Persist final results to database."""
    final = state.get("final_decision", {})
    fraud = state.get("fraud_evaluation", {})

    # Write document verification results back to claim_documents table
    doc_results = state.get("doc_verification", {}).get("documents", [])
    if doc_results:
        try:
            update_document_verification(state["claim_id"], doc_results)
        except Exception as e:
            logfire.warning(
                "pipeline.persist_result.doc_verification_update_failed",
                claim_id=state["claim_id"],
                error=str(e),
            )

    trace_json = _build_trace(state, "persist_result")

    try:
        persist_final_result(
            claim_id=state["claim_id"],
            decision=final.get("decision", "MANUAL_REVIEW"),
            approved_amount=final.get("approved_amount"),
            confidence_score=final.get(
                "confidence_score", state.get("confidence_score", 0.5)
            ),
            rejection_reasons=final.get("rejection_reasons", []),
            fraud_score=fraud.get("fraud_score") if fraud else None,
            fraud_signals=fraud.get("signals", []) if fraud else [],
            trace_json=trace_json,
        )
    except Exception as e:
        logfire.error(
            "pipeline.persist_result.failed",
            claim_id=state["claim_id"],
            error=str(e),
            _exc_info=True,
        )
        # Non-fatal, result is already in state

    return {"current_step": "PERSIST_RESULT"}


def persist_early_stop_node(state: ClaimState) -> dict:
    """Persist early stop result (NEEDS_REUPLOAD)."""
    # Write document verification results back to claim_documents table
    doc_results = state.get("doc_verification", {}).get("documents", [])
    if doc_results:
        try:
            update_document_verification(state["claim_id"], doc_results)
        except Exception as e:
            logfire.warning(
                "pipeline.persist_early_stop.doc_verification_update_failed",
                claim_id=state["claim_id"],
                error=str(e),
            )

    trace_json = _build_trace(state, "persist_early_stop")

    try:
        persist_early_stop(
            claim_id=state["claim_id"],
            reason=state.get("early_stop_reason", "UNKNOWN"),
            message=state.get("early_stop_message", "Document verification failed"),
            trace_json=trace_json,
        )
    except Exception as e:
        logfire.error(
            "pipeline.persist_early_stop.failed",
            claim_id=state["claim_id"],
            error=str(e),
            _exc_info=True,
        )

    return {"current_step": "PERSIST_EARLY_STOP"}


# node, the claim's step name for it, the state key it fills, the one-line summary
_TRACE_STEPS = [
    ("doc_verify", "doc_verification", "Document verification completed"),
    ("doc_extract", "extracted_data", "Data extraction completed"),
    ("policy_engine", "policy_evaluation", "Policy evaluation completed"),
    ("fraud_detection", "fraud_evaluation", "Fraud detection completed"),
    ("final_decision", "final_decision", "Final decision rendered"),
]


def describe_graph() -> dict:
    """The pipeline as nodes and edges, read off the compiled graph."""
    drawn = get_pipeline().get_graph()
    nodes = []
    for name in drawn.nodes:
        if name.startswith("__"):
            continue
        node = {"id": name, "step": _STEP_DB_NAMES.get(name), "critical": name in _CRITICAL_NODES}
        node.update(_NODE_IO.get(name, {}))
        nodes.append(node)
    edges = [{"from": e.source, "to": e.target, "conditional": bool(e.conditional)} for e in drawn.edges]
    return {"nodes": nodes, "edges": edges}


def _build_trace(state: ClaimState, ended_at: str) -> dict:
    """Build the full trace JSON for explainability."""
    degraded_steps = state.get("degraded_steps", [])
    runs = {r["node"]: r for r in state.get("step_runs") or []}
    trace = {
        "pipeline_version": "1.1.0",
        "degraded": len(degraded_steps) > 0,
        "degradation_notes": [f"{step} was skipped due to component failure" for step in degraded_steps],
        "steps": [],
    }

    for order, (node, key, summary) in enumerate(_TRACE_STEPS, start=1):
        if not state.get(key):
            continue
        step = {
            "step_name": _STEP_DB_NAMES[node],
            "step_order": order,
            "node": node,
            "status": "DEGRADED" if node in degraded_steps else "COMPLETED",
            "summary": summary,
            "details": state[key],
        }
        run = runs.get(node)
        if run:
            step["duration_ms"] = run["duration_ms"]
            if run.get("error"):
                step["error"] = run["error"]
        trace["steps"].append(step)

    if state.get("final_decision"):
        trace["final_decision"] = state["final_decision"]

    try:
        trace["graph"] = describe_graph()
        trace["path"] = [*runs.keys(), ended_at]
    except Exception as e:
        logfire.warning("pipeline.trace.graph_failed", claim_id=state.get("claim_id"), error=str(e))

    return trace


# Conditional Edge


def should_stop_early_check(state: ClaimState) -> str:
    """Conditional edge: if verification failed, stop early."""
    if state.get("should_stop_early", False):
        return "persist_early_stop"
    return "doc_extract"


# Build Graph


def build_pipeline() -> StateGraph:
    """
    Build the LangGraph pipeline for claims processing.

    Returns a compiled StateGraph ready to invoke.
    """
    graph = StateGraph(ClaimState)

    # Add nodes with error wrapping
    graph.add_node(
        "doc_verify", PipelineNode(run_doc_verification, "doc_verify", is_critical="doc_verify" in _CRITICAL_NODES)
    )
    graph.add_node(
        "doc_extract",
        PipelineNode(run_doc_extraction, "doc_extract", is_critical="doc_extract" in _CRITICAL_NODES),
    )
    graph.add_node(
        "policy_engine",
        PipelineNode(run_policy_engine, "policy_engine", is_critical="policy_engine" in _CRITICAL_NODES),
    )
    graph.add_node(
        "fraud_detection",
        PipelineNode(run_fraud_detection, "fraud_detection", is_critical="fraud_detection" in _CRITICAL_NODES),
    )
    graph.add_node(
        "final_decision",
        PipelineNode(run_final_decision, "final_decision", is_critical="final_decision" in _CRITICAL_NODES),
    )
    graph.add_node("persist_result", persist_result_node)
    graph.add_node("persist_early_stop", persist_early_stop_node)

    # Define edges, entry point is doc_verify, handler pre-loads all context
    graph.set_entry_point("doc_verify")

    # Conditional edge after verification
    graph.add_conditional_edges(
        "doc_verify",
        should_stop_early_check,
        {
            "persist_early_stop": "persist_early_stop",
            "doc_extract": "doc_extract",
        },
    )

    graph.add_edge("doc_extract", "policy_engine")
    graph.add_edge("policy_engine", "fraud_detection")
    graph.add_edge("fraud_detection", "final_decision")
    graph.add_edge("final_decision", "persist_result")
    graph.add_edge("persist_result", END)
    graph.add_edge("persist_early_stop", END)

    return graph.compile()


# Singleton compiled pipeline
_pipeline = None


def get_pipeline():
    """Get or create the compiled pipeline (singleton)."""
    global _pipeline
    if _pipeline is None:
        _pipeline = build_pipeline()
    return _pipeline
