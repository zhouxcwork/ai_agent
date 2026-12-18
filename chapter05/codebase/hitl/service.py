"""LangGraph 审批服务（FastAPI）。

启动（项目根目录）：
  uv run uvicorn hitl.service:app --app-dir code/chapter03/07/project3/v2 --port 8790
或在 v2 目录：npm run hitl:serve

鉴权：环境变量 HITL_API_KEY（与 platform.yaml hitl.api_key_env 对应）设置后
要求 Authorization: Bearer <key>；未设置时放行（本地离线开发）。
"""

from __future__ import annotations

import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Request
from langgraph.checkpoint.sqlite import SqliteSaver
from pydantic import BaseModel, Field

from hitl.graph import Command, build_graph

DB_PATH = Path(os.environ.get("HITL_DB", Path(__file__).with_name("hitl.db")))
DEFAULT_APPROVERS = [item.strip() for item in os.environ.get("HITL_APPROVERS", "zxc").split(",") if item.strip()]

app = FastAPI(title="codebase-agent HITL approval service", version="1.0.0")
_saver_context = SqliteSaver.from_conn_string(str(DB_PATH))
checkpointer = _saver_context.__enter__()
graph = build_graph(checkpointer=checkpointer)
_index_conn = sqlite3.connect(str(DB_PATH))
_index_conn.row_factory = sqlite3.Row
_index_conn.execute(
    """
    CREATE TABLE IF NOT EXISTS tickets_index (
        ticket_id TEXT PRIMARY KEY,
        approval_id TEXT,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        status TEXT NOT NULL,
        decided_by TEXT,
        reason TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
    )
    """
)
_index_conn.commit()


@contextmanager
def index():
    try:
        yield _index_conn
        _index_conn.commit()
    except Exception:
        _index_conn.rollback()
        raise


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


async def _authorize(request: Request) -> None:
    expected = os.environ.get("HITL_API_KEY")
    if not expected:
        return
    header = request.headers.get("authorization", "")
    if header != f"Bearer {expected}":
        raise HTTPException(status_code=401, detail="invalid bearer token")


class TicketCreate(BaseModel):
    approval_id: str = ""
    tool_name: str
    summary: str
    requested_by: str
    approvers: Optional[list[str]] = None
    allow_self_approve: bool = False


class TicketDecide(BaseModel):
    decision: str = Field(pattern="^(approve|reject)$")
    approver: str
    remark: str = ""


def _pending_interrupt(ticket_id: str) -> bool:
    snapshot = graph.get_state({"configurable": {"thread_id": ticket_id}})
    for task in snapshot.tasks:  # langgraph 1.x：tasks 是 tuple
        if task.interrupts:
            return True
    return False


def _view(row: sqlite3.Row) -> dict:
    status = row["status"]
    if status == "pending" and not _pending_interrupt(row["ticket_id"]):
        # 图已运行到终态（如自批），同步索引状态。
        state = graph.get_state({"configurable": {"thread_id": row["ticket_id"]}})
        outcome = (state.values or {}).get("outcome", "pending")
        status = outcome
        with index() as conn:
            conn.execute(
                "UPDATE tickets_index SET status = ?, decided_by = ?, decided_at = ? WHERE ticket_id = ?",
                (status, (state.values or {}).get("decided_by"), _now(), row["ticket_id"]),
            )
    return {
        "ticket_id": row["ticket_id"],
        "approval_id": row["approval_id"],
        "status": status,
        "tool_name": row["tool_name"],
        "summary": row["summary"],
        "requested_by": row["requested_by"],
        "decided_by": row["decided_by"],
        "reason": row["reason"],
        "created_at": row["created_at"],
    }


@app.get("/health")
async def health() -> dict:
    return {"status": "ok"}


@app.post("/tickets")
async def create_ticket(payload: TicketCreate, request: Request) -> dict:
    await _authorize(request)
    ticket_id = f"T-{uuid.uuid4().hex[:8]}"
    approvers = payload.approvers or DEFAULT_APPROVERS
    graph.invoke(
        {
            "ticket_id": ticket_id,
            "approval_id": payload.approval_id,
            "tool_name": payload.tool_name,
            "summary": payload.summary,
            "requested_by": payload.requested_by,
            "approvers": approvers,
            "allow_self_approve": payload.allow_self_approve,
            "audit": [],
        },
        config={"configurable": {"thread_id": ticket_id}},
    )
    state = graph.get_state({"configurable": {"thread_id": ticket_id}})
    outcome = (state.values or {}).get("outcome")
    status = outcome if outcome else "pending"
    with index() as conn:
        conn.execute(
            "INSERT INTO tickets_index (ticket_id, approval_id, tool_name, summary, requested_by, status, decided_by, reason, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                ticket_id,
                payload.approval_id,
                payload.tool_name,
                payload.summary,
                payload.requested_by,
                status,
                (state.values or {}).get("decided_by"),
                (state.values or {}).get("reason"),
                _now(),
                _now() if outcome else None,
            ),
        )
    return {"ticket_id": ticket_id, "status": status}


@app.get("/tickets")
async def list_tickets(request: Request) -> dict:
    await _authorize(request)
    rows = _index_conn.execute("SELECT * FROM tickets_index ORDER BY created_at DESC").fetchall()
    return {"tickets": [_view(row) for row in rows]}


@app.get("/tickets/{ticket_id}")
async def get_ticket(ticket_id: str, request: Request) -> dict:
    await _authorize(request)
    row = _index_conn.execute("SELECT * FROM tickets_index WHERE ticket_id = ?", (ticket_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="ticket not found")
    return _view(row)


@app.post("/tickets/{ticket_id}/decide")
async def decide_ticket(ticket_id: str, payload: TicketDecide, request: Request) -> dict:
    await _authorize(request)
    row = _index_conn.execute("SELECT * FROM tickets_index WHERE ticket_id = ?", (ticket_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="ticket not found")
    if row["status"] != "pending":
        raise HTTPException(status_code=409, detail=f"ticket already {row['status']}")
    graph.invoke(
        Command(resume={"action": payload.decision, "approver": payload.approver, "remark": payload.remark}),
        config={"configurable": {"thread_id": ticket_id}},
    )
    state = graph.get_state({"configurable": {"thread_id": ticket_id}})
    values = state.values or {}
    outcome = values.get("outcome", "pending")
    if outcome == "pending":
        # 无效决定者（不在名单 / 自批被拒）：图已重新 interrupt 等待合法审批人。
        row = _index_conn.execute("SELECT * FROM tickets_index WHERE ticket_id = ?", (ticket_id,)).fetchone()
        view = _view(row)
        view["reason"] = "决定无效（不在名单或不允许自批），工单仍在等待合法审批人"
        return view
    with index() as conn:
        conn.execute(
            "UPDATE tickets_index SET status = ?, decided_by = ?, reason = ?, decided_at = ? WHERE ticket_id = ?",
            (outcome, values.get("decided_by"), values.get("reason"), _now(), ticket_id),
        )
    row = _index_conn.execute("SELECT * FROM tickets_index WHERE ticket_id = ?", (ticket_id,)).fetchone()
    return _view(row)
