"""Tests for the final decision agent's verdict rules."""

import os
import sys
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))


def _state(policy_evaluation, degraded_steps=None):
    return {
        "policy_evaluation": policy_evaluation,
        "fraud_evaluation": {"fraud_score": 0.0, "requires_manual_review": False, "signals": []},
        "doc_verification": {"documents": [{"quality_score": 0.9}]},
        "extracted_data": {"extraction_confidence": 0.95},
        "degraded_steps": degraded_steps or [],
    }


@patch("agents.final_decision.get_llm", side_effect=RuntimeError("model unavailable"))
class TestVerdict:
    def test_degraded_policy_engine_goes_to_manual_review(self, _llm):
        from agents.final_decision import run_final_decision

        degraded = {
            "eligible": True,
            "decision_suggestion": "MANUAL_REVIEW",
            "approved_amount": None,
            "rejection_reasons": [],
            "rule_evaluations": [],
        }
        out = run_final_decision(_state(degraded, ["policy_engine"]))["final_decision"]
        assert out["decision"] == "MANUAL_REVIEW"
        assert out["approved_amount"] is None

    def test_no_amount_is_never_an_approval(self, _llm):
        from agents.final_decision import run_final_decision

        out = run_final_decision(_state({"eligible": True, "decision_suggestion": "APPROVED", "approved_amount": None}))
        assert out["final_decision"]["decision"] == "MANUAL_REVIEW"

    def test_clean_claim_is_approved_with_template_message(self, _llm):
        from agents.final_decision import run_final_decision

        policy = {"eligible": True, "decision_suggestion": "APPROVED", "approved_amount": 1350.0, "rejection_reasons": []}
        out = run_final_decision(_state(policy))["final_decision"]
        assert out["decision"] == "APPROVED"
        assert out["approved_amount"] == 1350.0
        assert "1350" in out["user_message"]
