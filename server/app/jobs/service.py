from __future__ import annotations

import asyncio
import hashlib
import json
import mimetypes
import secrets
import time
from pathlib import Path
from typing import Any

from ..comfy.workflows import (
    build_minimax_prompt,
    build_qwen_21_edit_prompt,
    build_qwen_21_t2i_prompt,
    build_qwen_prompt,
)
from ..db import Database
from .models import JOB_STATES


class JobService:
    def __init__(self, database: Database | str, comfy: Any, data_dir: str | Path, *, clock=time.time):
        self.db = database if isinstance(database, Database) else Database(database)
        self.comfy = comfy
        self.data_dir = Path(data_dir)
        self.clock = clock
        self.artifact_dir = self.data_dir / "artifacts"
        self.thumbnail_dir = self.data_dir / "cache" / "artifact-thumbnails"
        self.upload_dir = self.data_dir / "uploads"
        self._worker_task: asyncio.Task | None = None
        self._ws_task: asyncio.Task | None = None
        self._wake: asyncio.Event | None = None
        self._progress_by_prompt: dict[str, dict[str, Any]] = {}
        self._queue_positions: dict[str, int] = {}
        self._last_upload_cleanup: float = 0.0

    def create_job(self, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        if kind not in {"image", "video"}:
            raise ValueError("unsupported job kind")
        now = self.clock()
        job_id = "job_" + secrets.token_urlsafe(12)
        self.db.execute("INSERT INTO jobs(id,kind,status,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)", (job_id, kind, "queued", self.db.json_dumps(payload), now, now))
        for position, item in enumerate(payload.get("reference_files", [])):
            self.db.execute("INSERT INTO job_inputs(job_id,position,asset_id,filename) VALUES(?,?,?,?)", (job_id, position, item.get("asset_id"), item.get("filename", "reference")))
        return self.get_job(job_id)

    def wake_worker(self) -> None:
        if self._wake is not None:
            self._wake.set()

    def start_worker(self) -> None:
        if self._worker_task is not None and not self._worker_task.done():
            return
        self._wake = asyncio.Event()
        self._worker_task = asyncio.create_task(self._worker_loop())
        if callable(getattr(self.comfy, "ws_url", None)) and (self._ws_task is None or self._ws_task.done()):
            self._ws_task = asyncio.create_task(self._ws_loop())

    async def stop_worker(self) -> None:
        for attr in ("_ws_task", "_worker_task"):
            task = getattr(self, attr)
            setattr(self, attr, None)
            if task is not None:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

    async def _worker_loop(self) -> None:
        assert self._wake is not None
        await self.reconcile()
        self._maybe_cleanup_uploads()
        while True:
            processed = await self.run_once()
            if processed is not None:
                continue
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=1.0)
            except asyncio.TimeoutError:
                await self.reconcile()
                self._maybe_cleanup_uploads()
            self._wake.clear()

    async def _ws_loop(self) -> None:
        try:
            import websockets
        except ImportError:
            return
        while True:
            try:
                has_active = bool(
                    self.db.fetchone("SELECT 1 FROM jobs WHERE status IN ('submitted','running') LIMIT 1")
                )
                if not has_active:
                    await asyncio.sleep(1.5)
                    continue
                ws_url = self.comfy.ws_url("remote-comfyui")
                async with websockets.connect(ws_url, open_timeout=2.0, close_timeout=1.0) as ws:
                    async for raw in ws:
                        if not isinstance(raw, str):
                            continue
                        self._handle_ws_message(raw)
                        if not self.db.fetchone("SELECT 1 FROM jobs WHERE status IN ('submitted','running') LIMIT 1"):
                            break
            except asyncio.CancelledError:
                raise
            except Exception:
                await asyncio.sleep(2.0)

    def _handle_ws_message(self, raw: str) -> None:
        try:
            message = json.loads(raw)
        except ValueError:
            return
        if not isinstance(message, dict):
            return
        event_type = message.get("type")
        data = message.get("data")
        if not isinstance(data, dict):
            return
        prompt_id = data.get("prompt_id")
        if not isinstance(prompt_id, str) or not prompt_id:
            return
        if event_type == "progress":
            value = data.get("value")
            maximum = data.get("max")
            if isinstance(value, (int, float)) and isinstance(maximum, (int, float)) and maximum > 0:
                current = self._progress_by_prompt.get(prompt_id, {})
                self._progress_by_prompt[prompt_id] = {
                    **current,
                    "value": int(value),
                    "max": int(maximum),
                    **({"node": str(data["node"])} if data.get("node") is not None else {}),
                }
        elif event_type == "executing":
            node = data.get("node")
            if node is None:
                self._progress_by_prompt.pop(prompt_id, None)
            else:
                current = self._progress_by_prompt.get(prompt_id, {})
                self._progress_by_prompt[prompt_id] = {**current, "node": str(node)}

    def _attach_runtime_meta(self, job: dict[str, Any]) -> dict[str, Any]:
        prompt_id = job.get("prompt_id")
        if isinstance(prompt_id, str) and job.get("status") in {"submitted", "running"}:
            if prompt_id in self._queue_positions:
                job["queue_position"] = self._queue_positions[prompt_id]
            if prompt_id in self._progress_by_prompt:
                job["progress"] = dict(self._progress_by_prompt[prompt_id])
        return job

    def get_job(self, job_id: str) -> dict[str, Any]:
        row = self.db.fetchone("SELECT * FROM jobs WHERE id=?", (job_id,))
        if row is None:
            raise KeyError(job_id)
        result = dict(row)
        result["payload"] = self.db.json_loads(result.pop("payload_json"))
        result["artifacts"] = self.list_artifacts(job_id)
        return self._attach_runtime_meta(result)

    def list_jobs(self, *, limit: int = 50, status: str | None = None) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 100))
        if status is not None and status not in JOB_STATES:
            raise ValueError("invalid job status")
        rows = self.db.fetchall(
            "SELECT * FROM jobs WHERE (? IS NULL OR status=?) ORDER BY created_at DESC, rowid DESC LIMIT ?",
            (status, status, limit),
        )
        if not rows:
            return []
        job_ids = [row["id"] for row in rows]
        placeholders = ",".join("?" for _ in job_ids)
        artifact_rows = self.db.fetchall(
            f"SELECT a.*, j.payload_json AS job_payload_json FROM artifacts a LEFT JOIN jobs j ON a.job_id=j.id WHERE a.job_id IN ({placeholders}) ORDER BY a.created_at DESC, a.rowid DESC",
            job_ids,
        )
        artifacts_by_job: dict[str, list[dict[str, Any]]] = {}
        for arow in artifact_rows:
            artifacts_by_job.setdefault(arow["job_id"], []).append(self._artifact_response(arow))
        results: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            item["payload"] = self.db.json_loads(item.pop("payload_json"))
            item["artifacts"] = artifacts_by_job.get(item["id"], [])
            results.append(self._attach_runtime_meta(item))
        return results

    def mark_submitted(self, job_id: str, prompt_id: str) -> None:
        self.db.execute("UPDATE jobs SET status='submitted',prompt_id=?,updated_at=? WHERE id=?", (prompt_id, self.clock(), job_id))

    def mark_running(self, job_id: str) -> None:
        now = self.clock()
        self.db.execute("UPDATE jobs SET status='running',started_at=COALESCE(started_at,?),updated_at=? WHERE id=?", (now, now, job_id))

    def cancel(self, job_id: str) -> dict[str, Any]:
        with self.db.transaction() as connection:
            row = connection.execute("SELECT status FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            if row["status"] in {"queued", "uploading"}:
                connection.execute("UPDATE jobs SET status='canceled',updated_at=? WHERE id=?", (self.clock(), job_id))
        return self.get_job(job_id)

    async def cancel_async(self, job_id: str) -> dict[str, Any]:
        with self.db.transaction() as connection:
            row = connection.execute("SELECT status,prompt_id FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            status = row["status"]
            prompt_id = row["prompt_id"]
            if status in {"queued", "uploading"}:
                connection.execute("UPDATE jobs SET status='canceled',updated_at=? WHERE id=?", (self.clock(), job_id))
                return self.get_job(job_id)
        if status in {"submitted", "running"}:
            running_ids: set[str] = set()
            if callable(getattr(self.comfy, "get_queue", None)):
                try:
                    running_ids, _ = _extract_queue_ids(await self.comfy.get_queue())
                except Exception:
                    pass
            if prompt_id and callable(getattr(self.comfy, "delete_queue_items", None)):
                try:
                    await self.comfy.delete_queue_items([prompt_id])
                except Exception:
                    pass
            if (status == "running" or (prompt_id and prompt_id in running_ids)) and callable(getattr(self.comfy, "interrupt", None)):
                try:
                    await self.comfy.interrupt()
                except Exception:
                    pass
            with self.db.transaction() as connection:
                current = connection.execute("SELECT status FROM jobs WHERE id=?", (job_id,)).fetchone()
                if current and current["status"] in {"queued", "uploading", "submitted", "running"}:
                    connection.execute("UPDATE jobs SET status='canceled',updated_at=? WHERE id=?", (self.clock(), job_id))
            if prompt_id:
                self._progress_by_prompt.pop(prompt_id, None)
                self._queue_positions.pop(prompt_id, None)
        return self.get_job(job_id)

    async def _upload_reference_files(self, payload: dict[str, Any]) -> list[str]:
        references = list(payload.get("reference_images", []))
        for index, upload in enumerate(payload.get("reference_files", [])):
            result = await self.comfy.upload_image(
                upload["filename"],
                Path(upload["path"]).read_bytes(),
                content_type=upload.get("mime_type", "application/octet-stream"),
            )
            if index >= len(references):
                references.append(upload["filename"])
            if isinstance(result, dict) and isinstance(result.get("name"), str) and result["name"]:
                references[index] = result["name"]
        return references

    async def run_once(self) -> dict[str, Any] | None:
        with self.db.transaction() as connection:
            row = connection.execute("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at LIMIT 1").fetchone()
            if row is None:
                return None
            connection.execute("UPDATE jobs SET status='uploading',updated_at=? WHERE id=?", (self.clock(), row["id"]))
        job_id = row["id"]
        payload = self.db.json_loads(row["payload_json"])
        try:
            if payload.get("seed") is None:
                payload["seed"] = secrets.randbits(63)
                self.db.execute(
                    "UPDATE jobs SET payload_json=?,updated_at=? WHERE id=?",
                    (self.db.json_dumps(payload), self.clock(), job_id),
                )
            if row["kind"] == "image":
                workflow = payload.get("workflow", "qwen_edit_2511")
                if workflow not in (
                    "qwen_edit_2511",
                    "qwen_image_2_1_8gb_edit",
                    "qwen_image_2_1_8gb_t2i",
                ):
                    raise ValueError(f"unsupported image workflow: {workflow}")
                if workflow == "qwen_image_2_1_8gb_t2i":
                    prompt = build_qwen_21_t2i_prompt(
                        payload["prompt"],
                        payload["width"],
                        payload["height"],
                        seed=payload.get("seed"),
                    )
                else:
                    references = await self._upload_reference_files(payload)
                    if workflow == "qwen_image_2_1_8gb_edit":
                        prompt = build_qwen_21_edit_prompt(
                            references,
                            payload["prompt"],
                            payload["width"],
                            payload["height"],
                            seed=payload.get("seed"),
                        )
                    else:
                        prompt = build_qwen_prompt(references, payload["prompt"], seed=payload.get("seed"))
            else:
                references = await self._upload_reference_files(payload)
                prompt = build_minimax_prompt(
                    references,
                    payload["prompt"],
                    width=payload.get("width", 1344),
                    height=payload.get("height", 768),
                    frames=payload.get("frames", 124),
                    seed=payload.get("seed"),
                )
            current = self.db.fetchone("SELECT status FROM jobs WHERE id=?", (job_id,))
            if current is not None and current["status"] == "canceled":
                return self.get_job(job_id)
            queued = await self.comfy.queue_prompt(prompt, client_id="remote-comfyui")
            prompt_id = queued.get("prompt_id")
            if not isinstance(prompt_id, str) or not prompt_id:
                raise RuntimeError("ComfyUI did not return a prompt id")
            self.mark_submitted(job_id, prompt_id)
            history = await self.comfy.get_history(prompt_id)
            await self._apply_history(job_id, prompt_id, history, allow_lost=False)
        except Exception as exc:
            self.db.execute("UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=? AND status!='canceled'", (str(exc)[:500], self.clock(), job_id))
        return self.get_job(job_id)

    async def reconcile(self) -> None:
        rows = self.db.fetchall("SELECT id,prompt_id,status,updated_at FROM jobs WHERE status IN ('submitted','running') AND prompt_id IS NOT NULL")
        if not rows:
            return
        running_ids: set[str] | None = None
        pending_positions: dict[str, int] | None = None
        if callable(getattr(self.comfy, "get_queue", None)):
            try:
                running_ids, pending_positions = _extract_queue_ids(await self.comfy.get_queue())
            except Exception:
                running_ids, pending_positions = None, None
        for row in rows:
            try:
                history = await self.comfy.get_history(row["prompt_id"])
                await self._apply_history(
                    row["id"],
                    row["prompt_id"],
                    history,
                    queue_running=running_ids,
                    queue_pending=pending_positions,
                    updated_at=float(row["updated_at"]),
                    allow_lost=True,
                )
            except Exception:
                continue

    async def _apply_history(
        self,
        job_id: str,
        prompt_id: str,
        history: dict[str, Any],
        *,
        queue_running: set[str] | None = None,
        queue_pending: dict[str, int] | None = None,
        updated_at: float | None = None,
        allow_lost: bool = False,
    ) -> None:
        record = history.get(prompt_id) if isinstance(history, dict) else None
        if not isinstance(record, dict):
            if queue_running is not None and queue_pending is not None:
                if prompt_id in queue_running:
                    self._queue_positions.pop(prompt_id, None)
                    self.mark_running(job_id)
                elif prompt_id in queue_pending:
                    self._queue_positions[prompt_id] = queue_pending[prompt_id]
                elif allow_lost and updated_at is not None and (self.clock() - updated_at) >= 5.0:
                    self._progress_by_prompt.pop(prompt_id, None)
                    self._queue_positions.pop(prompt_id, None)
                    self.db.execute(
                        "UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=? AND status IN ('submitted','running')",
                        ("ComfyUI task was lost or interrupted", self.clock(), job_id),
                    )
            elif not callable(getattr(self.comfy, "get_queue", None)):
                self.mark_running(job_id)
            return
        self._progress_by_prompt.pop(prompt_id, None)
        self._queue_positions.pop(prompt_id, None)
        status = record.get("status", {})
        if status.get("status_str") == "error":
            message = "ComfyUI execution failed"
            for event in reversed(status.get("messages", [])):
                if isinstance(event, (list, tuple)) and len(event) == 2 and event[0] == "execution_error" and isinstance(event[1], dict):
                    detail = event[1].get("exception_message")
                    if isinstance(detail, str) and detail.strip():
                        message = f"ComfyUI execution failed: {detail.strip()}"
                    break
            self.db.execute("UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=?", (message[:500], self.clock(), job_id))
            return
        if not status.get("completed") and status.get("status_str") not in {"success", "succeeded"}:
            self.mark_running(job_id)
            return
        outputs = list(_iter_outputs(record.get("outputs", {})))
        if outputs and not callable(getattr(self.comfy, "view", None)):
            self.db.execute("UPDATE jobs SET status='succeeded',updated_at=? WHERE id=?", (self.clock(), job_id))
            return
        saved_count = 0
        failed_downloads = 0
        for output in outputs:
            try:
                content = await self.comfy.view(output["filename"], subfolder=output.get("subfolder", ""), folder_type=output.get("type", "output"))
            except Exception:
                failed_downloads += 1
                continue
            mime = mimetypes.guess_type(output["filename"])[0] or "application/octet-stream"
            self.add_artifact(job_id, mime, content, output["filename"])
            saved_count += 1
        if outputs and saved_count == 0 and failed_downloads > 0:
            self.db.execute(
                "UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=?",
                ("Failed to download generated outputs from ComfyUI", self.clock(), job_id),
            )
            return
        self.db.execute("UPDATE jobs SET status='succeeded',updated_at=? WHERE id=?", (self.clock(), job_id))

    def add_artifact(self, job_id: str, mime_type: str, content: bytes, source_name: str) -> dict[str, Any]:
        digest = hashlib.sha256(content).digest()
        for row in self.db.fetchall(
            "SELECT * FROM artifacts WHERE job_id=? AND mime_type=? AND size=?",
            (job_id, mime_type, len(content)),
        ):
            existing_path = Path(row["storage_path"])
            try:
                if existing_path.is_file() and hashlib.sha256(existing_path.read_bytes()).digest() == digest:
                    return self.get_artifact(row["id"])
            except OSError:
                continue
        artifact_id = "artifact_" + secrets.token_urlsafe(12)
        suffix = Path(source_name).suffix.lower()[:10] or ".bin"
        path = self.artifact_dir / f"{artifact_id}{suffix}"
        self.artifact_dir.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        self.db.execute("INSERT INTO artifacts(id,job_id,mime_type,storage_path,size,created_at) VALUES(?,?,?,?,?,?)", (artifact_id, job_id, mime_type, str(path), len(content), self.clock()))
        return self.get_artifact(artifact_id)

    def list_artifacts(self, job_id: str | None = None, *, limit: int | None = None, offset: int = 0) -> list[dict[str, Any]]:
        sql = (
            "SELECT a.*, j.payload_json AS job_payload_json "
            "FROM artifacts a LEFT JOIN jobs j ON a.job_id = j.id"
        )
        params: list[Any] = []
        if job_id is not None:
            sql += " WHERE a.job_id=?"
            params.append(job_id)
        sql += " ORDER BY a.created_at DESC, a.rowid DESC"
        if limit is not None:
            sql += " LIMIT ? OFFSET ?"
            params.extend([max(1, min(int(limit), 200)), max(0, int(offset))])
        rows = self.db.fetchall(sql, params)
        return [self._artifact_response(row) for row in rows]

    def get_artifact(self, artifact_id: str) -> dict[str, Any]:
        row = self.db.fetchone(
            "SELECT a.*, j.payload_json AS job_payload_json FROM artifacts a LEFT JOIN jobs j ON a.job_id = j.id WHERE a.id=?",
            (artifact_id,),
        )
        if row is None:
            raise KeyError(artifact_id)
        return self._artifact_response(row)

    def get_artifact_file(self, artifact_id: str) -> tuple[dict[str, Any], Path]:
        row = self.db.fetchone("SELECT * FROM artifacts WHERE id=?", (artifact_id,))
        if row is None:
            raise KeyError(artifact_id)
        path = Path(row["storage_path"]).resolve()
        if self.artifact_dir.resolve() not in path.parents or not path.is_file():
            raise KeyError(artifact_id)
        return dict(row), path

    def delete_artifact(self, artifact_id: str) -> None:
        row = self.db.fetchone("SELECT storage_path FROM artifacts WHERE id=?", (artifact_id,))
        if row is None:
            raise KeyError(artifact_id)
        path = Path(row["storage_path"]).resolve()
        if path.parent != self.artifact_dir.resolve():
            raise PermissionError("artifact path is outside storage")
        path.unlink(missing_ok=True)
        for thumb in self.thumbnail_dir.glob(f"{artifact_id}-*.webp"):
            thumb.unlink(missing_ok=True)
        self.db.execute("DELETE FROM artifacts WHERE id=?", (artifact_id,))

    def read_artifact(self, artifact_id: str, start: int = 0, end: int | None = None) -> tuple[bytes, int, str]:
        row = self.db.fetchone("SELECT * FROM artifacts WHERE id=?", (artifact_id,))
        if row is None:
            raise KeyError(artifact_id)
        path = Path(row["storage_path"]).resolve()
        if self.artifact_dir.resolve() not in path.parents:
            raise PermissionError("artifact path is outside storage")
        total = int(row["size"])
        start = max(0, min(start, total))
        end = total - 1 if end is None else max(start, min(end, total - 1))
        with path.open("rb") as handle:
            handle.seek(start)
            data = handle.read(max(0, end - start + 1))
        return data, total, row["mime_type"]

    def _maybe_cleanup_uploads(self) -> None:
        now = self.clock()
        if now - self._last_upload_cleanup < 3600:
            return
        self._last_upload_cleanup = now
        try:
            self.cleanup_stale_uploads()
        except Exception:
            pass

    def cleanup_stale_uploads(self, *, max_age_seconds: float = 7 * 86400) -> int:
        cutoff = self.clock() - max_age_seconds
        rows = self.db.fetchall(
            """
            SELECT u.id, u.storage_path FROM uploads u
            WHERE u.created_at < ?
              AND u.id NOT IN (
                SELECT ji.asset_id FROM job_inputs ji
                JOIN jobs j ON j.id = ji.job_id
                WHERE ji.asset_id IS NOT NULL
                  AND (
                    j.status IN ('queued','uploading','submitted','running')
                    OR j.id IN (SELECT id FROM jobs ORDER BY created_at DESC LIMIT 50)
                  )
              )
            """,
            (cutoff,),
        )
        if not rows:
            return 0
        upload_root = self.upload_dir.resolve()
        deleted = 0
        with self.db.transaction() as connection:
            for row in rows:
                try:
                    path = Path(row["storage_path"]).resolve()
                    if upload_root in path.parents:
                        path.unlink(missing_ok=True)
                except OSError:
                    pass
                connection.execute("DELETE FROM uploads WHERE id=?", (row["id"],))
                deleted += 1
        return deleted

    @staticmethod
    def _artifact_response(row: Any) -> dict[str, Any]:
        result: dict[str, Any] = {
            "id": row["id"],
            "job_id": row["job_id"],
            "mime_type": row["mime_type"],
            "size": row["size"],
            "created_at": row["created_at"],
            "thumbnail_url": f"/api/v1/artifacts/{row['id']}/thumbnail",
        }
        payload_json = row["job_payload_json"] if "job_payload_json" in row.keys() else None
        if isinstance(payload_json, str) and payload_json:
            try:
                payload = json.loads(payload_json)
            except ValueError:
                payload = None
            if isinstance(payload, dict):
                if isinstance(payload.get("workflow"), str):
                    result["workflow"] = payload["workflow"]
                if isinstance(payload.get("prompt"), str):
                    result["prompt"] = payload["prompt"][:120]
                for key in ("width", "height", "frames"):
                    if isinstance(payload.get(key), int):
                        result[key] = payload[key]
        return result


def _extract_queue_ids(queue_data: Any) -> tuple[set[str], dict[str, int]]:
    if not isinstance(queue_data, dict):
        return set(), {}
    running: set[str] = set()
    for item in queue_data.get("queue_running", []) or []:
        if isinstance(item, (list, tuple)) and len(item) >= 2 and isinstance(item[1], str):
            running.add(item[1])
    pending: dict[str, int] = {}
    position = 1
    for item in queue_data.get("queue_pending", []) or []:
        if isinstance(item, (list, tuple)) and len(item) >= 2 and isinstance(item[1], str):
            pending[item[1]] = position
            position += 1
    return running, pending


def _iter_outputs(outputs: Any):
    if not isinstance(outputs, dict):
        return
    for node_output in outputs.values():
        if not isinstance(node_output, dict):
            continue
        for key in ("images", "gifs", "videos"):
            values = node_output.get(key, [])
            if isinstance(values, list):
                for value in values:
                    if isinstance(value, dict) and isinstance(value.get("filename"), str):
                        yield value
