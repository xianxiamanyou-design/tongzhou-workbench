"""Fail-closed classification of a Hermes turn for this local ACP adapter."""


def classify_outcome(result, protocol_reason):
    if protocol_reason == "cancelled" or (result and result.get("interrupted")):
        return "cancelled"
    if not isinstance(result, dict) or protocol_reason != "end_turn":
        return "refusal"
    exit_reason = str(result.get("turn_exit_reason") or "")
    if exit_reason.startswith("max_iterations") or exit_reason == "budget_exhausted":
        return "max_turn_requests"
    if (
        result.get("completed") is not True
        or result.get("failed")
        or result.get("partial")
        or result.get("error")
    ):
        return "refusal"
    return "end_turn"
