"""审批图：谁能批、能否自批。

工单生命周期（LangGraph 1.x 写法，参照 chapter03/06 demos/04_hitl）：
intake 登记 → gate_check（发起人可自批？）→
  自动分支 auto_approve（谁发起谁批，图内自批）→ finalize
  人工分支 human_review（interrupt 等待）→ record（校验审批人身份与自批规则，
  resume 传值只取 action/remark，身份由请求侧 approver 带入节点补全）→ finalize

approvals 通道用 operator.add reducer 累积审计记录，不做覆盖。
"""

from __future__ import annotations

import operator
from typing import Annotated, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt


class TicketState(TypedDict):
    ticket_id: str
    approval_id: str
    tool_name: str
    summary: str
    requested_by: str
    approvers: list[str]
    allow_self_approve: bool
    decision: NotRequired[dict]
    audit: Annotated[list[dict], operator.add]
    outcome: NotRequired[str]
    decided_by: NotRequired[str]
    reason: NotRequired[str]


class GraphDeps(TypedDict, total=False):
    """保留扩展位：后续可注入外部审计接收器等。"""


def _now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat()


def intake(state: TicketState) -> dict:
    return {
        "audit": [
            {
                "event": "ticket_created",
                "ticket_id": state["ticket_id"],
                "tool_name": state["tool_name"],
                "requested_by": state["requested_by"],
                "at": _now(),
            }
        ]
    }


def gate_check(state: TicketState) -> str:
    """路由：发起人在审批人名单且允许自批 → 自动分支；否则人工审批。"""
    if state.get("allow_self_approve") and state["requested_by"] in state["approvers"]:
        return "auto_approve"
    return "human_review"


def auto_approve(state: TicketState) -> dict:
    return {
        "outcome": "approved",
        "decided_by": state["requested_by"],
        "reason": "发起人自批（allow_self_approve）",
        "audit": [
            {
                "event": "self_approved",
                "actor": state["requested_by"],
                "via": "self",
                "at": _now(),
            }
        ],
    }


def human_review(state: TicketState) -> dict:
    notice = ""
    # interrupt 循环：无效决定者（不在名单 / 发起人自批）不消耗工单，
    # 携提示重新暂停，等待合法审批人的 Command(resume=...)。
    for _ in range(20):
        payload = {
            "ticket_id": state["ticket_id"],
            "tool_name": state["tool_name"],
            "summary": state["summary"],
            "requested_by": state["requested_by"],
            "approvers": state["approvers"],
            "hint": "POST /tickets/{id}/decide with {decision, approver, remark}",
            "notice": notice,
        }
        resumed = interrupt(payload)
        action = str(resumed.get("action", ""))
        approver = str(resumed.get("approver", ""))
        remark = str(resumed.get("remark", ""))
        if action not in ("approve", "reject"):
            notice = f"未知决定 {action!r}，请用 approve/reject"
            continue
        if approver not in state["approvers"]:
            notice = f"{approver} 不在审批人名单 {state['approvers']} 内，请由名单内审批人重新决定"
            continue
        if approver == state["requested_by"] and not state.get("allow_self_approve"):
            notice = f"发起人 {approver} 不能自批（allow_self_approve=False）"
            continue
        outcome = "approved" if action == "approve" else "rejected"
        return {
            "outcome": outcome,
            "decided_by": approver,
            "reason": remark,
            "audit": [{"event": outcome, "actor": approver, "remark": remark, "at": _now()}],
        }
    return {
        "outcome": "invalid_decision",
        "decided_by": None,
        "reason": "连续多次无效决定，工单作废",
        "audit": [{"event": "invalid_decision", "at": _now()}],
    }


def finalize(state: TicketState) -> dict:
    return {
        "audit": [
            {"event": "ticket_finalized", "outcome": state.get("outcome"), "at": _now()}
        ]
    }


def build_graph(checkpointer=None):
    builder = StateGraph(TicketState)
    builder.add_node("intake", intake)
    builder.add_node("auto_approve", auto_approve)
    builder.add_node("human_review", human_review)
    builder.add_node("finalize", finalize)
    builder.add_edge(START, "intake")
    builder.add_conditional_edges(
        "intake",
        gate_check,
        {"auto_approve": "auto_approve", "human_review": "human_review"},
    )
    builder.add_edge("auto_approve", "finalize")
    builder.add_edge("human_review", "finalize")
    builder.add_edge("finalize", END)
    return builder.compile(checkpointer=checkpointer)


__all__ = ["TicketState", "build_graph", "Command"]
