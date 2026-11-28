"""Tests for what the pipeline records about a run: timings, the path taken and the graph itself."""

import os
import sys
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))


def test_graph_is_read_from_the_compiled_pipeline():
    from core.pipeline import describe_graph

    graph = describe_graph()
    ids = [n["id"] for n in graph["nodes"]]
    assert ids[:5] == ["doc_verify", "doc_extract", "policy_engine", "fraud_detection", "final_decision"]
    assert [n["id"] for n in graph["nodes"] if n["critical"]] == ["doc_verify"]

    after_verify = {(e["to"], e["conditional"]) for e in graph["edges"] if e["from"] == "doc_verify"}
    assert after_verify == {("doc_extract", True), ("persist_early_stop", True)}
    assert {"from": "final_decision", "to": "persist_result", "conditional": False} in graph["edges"]


@patch("core.pipeline.update_claim_status")
def test_node_records_its_run(_status):
    from core.pipeline import PipelineNode

    node = PipelineNode(lambda state: {"extracted_data": {"x": 1}}, "doc_extract", is_critical=False)
    out = node({"claim_id": "c", "step_runs": [{"node": "doc_verify", "duration_ms": 5, "outcome": "completed"}]})
    assert [r["node"] for r in out["step_runs"]] == ["doc_verify", "doc_extract"]
    assert out["step_runs"][1]["outcome"] == "completed"
    assert out["extracted_data"] == {"x": 1}


@patch("core.pipeline.update_claim_status")
def test_degraded_node_records_the_error(_status):
    from core.pipeline import PipelineNode

    def boom(state):
        raise RuntimeError("model unavailable")

    out = PipelineNode(boom, "fraud_detection", is_critical=False)({"claim_id": "c"})
    run = out["step_runs"][-1]
    assert run["outcome"] == "degraded"
    assert run["error"] == "RuntimeError: model unavailable"
    assert out["degraded_steps"] == ["fraud_detection"]


def test_trace_of_an_early_stop():
    from core.pipeline import _build_trace

    state = {
        "claim_id": "c",
        "doc_verification": {"should_stop_early": True},
        "step_runs": [{"node": "doc_verify", "duration_ms": 1200, "outcome": "completed"}],
    }
    trace = _build_trace(state, "persist_early_stop")
    assert trace["path"] == ["doc_verify", "persist_early_stop"]
    assert [s["node"] for s in trace["steps"]] == ["doc_verify"]
    assert trace["steps"][0]["duration_ms"] == 1200


def test_trace_marks_any_degraded_step():
    from core.pipeline import _build_trace

    state = {
        "claim_id": "c",
        "doc_verification": {"ok": True},
        "extracted_data": {"ok": True},
        "policy_evaluation": {"decision_suggestion": "MANUAL_REVIEW"},
        "degraded_steps": ["policy_engine"],
        "step_runs": [
            {"node": "doc_verify", "duration_ms": 10, "outcome": "completed"},
            {"node": "doc_extract", "duration_ms": 20, "outcome": "completed"},
            {"node": "policy_engine", "duration_ms": 30, "outcome": "degraded", "error": "ValueError: bad"},
        ],
    }
    steps = {s["node"]: s for s in _build_trace(state, "persist_result")["steps"]}
    assert steps["policy_engine"]["status"] == "DEGRADED"
    assert steps["policy_engine"]["error"] == "ValueError: bad"
    assert steps["doc_extract"]["status"] == "COMPLETED"
