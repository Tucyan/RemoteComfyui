from __future__ import annotations

from io import BytesIO
import mimetypes
import hashlib
import math
import os
import secrets
import shutil
import time
import warnings
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response, StreamingResponse
from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..jobs.service import JobService
from ..libraries.service import LibraryService
from ..security import PairingService
from ..settings import Settings


class PairRequest(BaseModel):
    code: str
    name: str = Field(min_length=1, max_length=120)


class ImageJobRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")
    prompt: str = Field(min_length=1, max_length=10000)
    workflow: Literal["qwen_edit_2511", "qwen_image_2_1_8gb_edit", "qwen_image_2_1_8gb_t2i"] = "qwen_edit_2511"
    reference_asset_ids: list[str] = Field(alias="referenceAssetIds", min_length=0, max_length=10)
    edit_size_mode: Literal["scale", "dimensions"] | None = Field(default=None, alias="editSizeMode")
    scale_factor: float | None = Field(default=None, alias="scaleFactor", gt=0)
    width: int | None = Field(default=None, gt=0)
    height: int | None = Field(default=None, gt=0)
    seed: int | None = None

    @field_validator("scale_factor", mode="before")
    @classmethod
    def strict_scale_factor(cls, value):
        if value is None:
            return value
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("scaleFactor must be a JSON number")
        if not math.isfinite(float(value)):
            raise ValueError("scaleFactor must be finite")
        return value

    @field_validator("width", "height", mode="before")
    @classmethod
    def strict_dimension(cls, value):
        if value is None:
            return value
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("width and height must be JSON integers")
        return value

    @field_validator("prompt")
    @classmethod
    def non_blank_prompt(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("prompt must not be blank")
        return value

    @model_validator(mode="after")
    def validate_workflow_parameters(self) -> "ImageJobRequest":
        count = len(self.reference_asset_ids)
        has_dimensions = self.width is not None or self.height is not None
        has_scale = self.edit_size_mode is not None or self.scale_factor is not None
        if self.workflow == "qwen_edit_2511":
            if not 1 <= count <= 3:
                raise ValueError("qwen_edit_2511 requires 1 to 3 reference images")
            if has_dimensions or has_scale:
                raise ValueError("legacy Qwen Edit does not accept size parameters")
            return self
        if self.workflow == "qwen_image_2_1_8gb_edit":
            if not 1 <= count <= 10:
                raise ValueError("qwen_image_2_1_8gb_edit requires 1 to 10 reference images")
            if self.edit_size_mode == "scale":
                if self.scale_factor is None:
                    raise ValueError("scaleFactor is required in scale mode")
                if not 0.5 <= self.scale_factor <= 2.0:
                    raise ValueError("scaleFactor must be between 0.5 and 2.0")
                if has_dimensions:
                    raise ValueError("width and height are not accepted in scale mode")
            elif self.edit_size_mode == "dimensions":
                if self.width is None or self.height is None:
                    raise ValueError("width and height are required in dimensions mode")
                if self.scale_factor is not None:
                    raise ValueError("scaleFactor is not accepted in dimensions mode")
            else:
                raise ValueError("editSizeMode must be scale or dimensions")
            return self
        if count != 0:
            raise ValueError("qwen_image_2_1_8gb_t2i requires zero reference images")
        if self.width is None or self.height is None:
            raise ValueError("width and height are required for qwen_image_2_1_8gb_t2i")
        if has_scale:
            raise ValueError("edit size parameters are not accepted for qwen_image_2_1_8gb_t2i")
        return self


class VideoJobRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")
    prompt: str = Field(min_length=1, max_length=10000)
    reference_asset_ids: list[str] = Field(alias="referenceAssetIds", min_length=1, max_length=9)
    width: int = 1344
    height: int = 768
    frames: int = 124
    resolution_preset: str | None = Field(default=None, alias="resolutionPreset")
    seed: int | None = None

    @field_validator("prompt")
    @classmethod
    def non_blank_prompt(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("prompt must not be blank")
        return value


def register_public_routes(app, settings: Settings, pairing: PairingService, jobs: JobService, libraries: LibraryService) -> None:
    router = APIRouter(prefix="/api/v1")

    def device(request: Request) -> dict[str, object]:
        authorization = request.headers.get("authorization", "")
        scheme, _, token = authorization.partition(" ")
        if scheme.casefold() != "bearer" or not token:
            raise HTTPException(status_code=401, detail="device authentication required", headers={"WWW-Authenticate": "Bearer"})
        try:
            return pairing.authenticate(token.strip())
        except PermissionError as exc:
            raise HTTPException(status_code=401, detail="invalid device token", headers={"WWW-Authenticate": "Bearer"}) from exc

    @router.post("/pair")
    async def pair(payload: PairRequest):
        try:
            return {"token": pairing.redeem_pairing_code(payload.code, payload.name)}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="invalid or expired pairing code") from exc

    @router.post("/uploads/images")
    async def upload_images(request: Request, files: list[UploadFile] = File(...)):
        device(request)
        if not files or len(files) > 10:
            raise HTTPException(status_code=422, detail="one to ten images are allowed")
        results = []
        for upload in files:
            content_type = (upload.content_type or "").lower()
            suffix = Path(upload.filename or "").suffix.lower()
            if content_type not in {"image/png", "image/jpeg", "image/webp"} or suffix not in {".png", ".jpg", ".jpeg", ".webp"}:
                raise HTTPException(status_code=415, detail="only PNG, JPEG, and WebP images are allowed")
            content = await upload.read()
            if not content or len(content) > settings.max_upload_size_bytes:
                raise HTTPException(status_code=413, detail="image exceeds upload limit")
            try:
                asset = await run_in_threadpool(
                    _save_upload_asset,
                    settings,
                    jobs,
                    filename=Path(upload.filename or "image").name,
                    suffix=suffix,
                    content_type=content_type,
                    content=content,
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            results.append(asset)
        return {"assets": results}

    async def create_job(request: Request, kind: str, payload: ImageJobRequest | VideoJobRequest):
        device(request)
        rows = []
        for asset_id in payload.reference_asset_ids:
            row = jobs.db.fetchone("SELECT * FROM uploads WHERE id=?", (asset_id,))
            if row is None:
                raise HTTPException(status_code=422, detail="unknown reference asset")
            rows.append(row)
        workflow = payload.workflow if kind == "image" else "minimax_h3"
        values = {"prompt": payload.prompt, "workflow": workflow, "reference_images": [row["filename"] for row in rows], "reference_files": [{"asset_id": row["id"], "filename": row["filename"], "path": row["storage_path"], "mime_type": row["mime_type"]} for row in rows], "reference_asset_ids": payload.reference_asset_ids}
        try:
            if kind == "video":
                width, height = _video_dimensions(payload)
                values.update({"width": width, "height": height, "frames": payload.frames})
            if payload.seed is not None:
                values["seed"] = payload.seed
            # Workflow builders are the canonical validation boundary.
            if kind == "image":
                _apply_image_workflow_values(values, payload, rows)
            else:
                from ..comfy.workflows import build_minimax_prompt
                build_minimax_prompt(values["reference_images"], payload.prompt, width=values["width"], height=values["height"], frames=payload.frames, seed=payload.seed)
            created = jobs.create_job(kind, values)
            jobs.wake_worker()
            return _public_job(created)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @router.post("/jobs/image", status_code=202)
    async def image_job(request: Request, payload: ImageJobRequest):
        return await create_job(request, "image", payload)

    @router.post("/jobs/video", status_code=202)
    async def video_job(request: Request, payload: VideoJobRequest):
        return await create_job(request, "video", payload)

    @router.get("/jobs")
    async def job_list(request: Request, limit: int = 50, status: str | None = None):
        device(request)
        try:
            return {"jobs": [_public_job(job) for job in jobs.list_jobs(limit=limit, status=status)]}
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @router.get("/jobs/{job_id}")
    async def job_detail(request: Request, job_id: str):
        device(request)
        try:
            return _public_job(jobs.get_job(job_id))
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="job not found") from exc

    @router.post("/jobs/{job_id}/cancel")
    async def cancel_job(request: Request, job_id: str):
        device(request)
        try:
            return _public_job(await jobs.cancel_async(job_id))
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="job not found") from exc

    @router.get("/artifacts")
    async def artifacts(request: Request, limit: int | None = None, offset: int = 0):
        device(request)
        if limit is None:
            return {"artifacts": jobs.list_artifacts()}
        safe_limit = max(1, min(limit, 200))
        safe_offset = max(0, offset)
        rows = jobs.list_artifacts(limit=safe_limit + 1, offset=safe_offset)
        return {"artifacts": rows[:safe_limit], "has_more": len(rows) > safe_limit}

    @router.get("/artifacts/{artifact_id}/thumbnail")
    async def artifact_thumbnail(request: Request, artifact_id: str):
        device(request)
        try:
            artifact, path = jobs.get_artifact_file(artifact_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="artifact not found") from exc
        try:
            content = await run_in_threadpool(
                _artifact_thumbnail,
                path,
                jobs.thumbnail_dir,
                artifact_id,
                artifact["mime_type"],
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail="artifact thumbnail unavailable") from exc
        except (UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning, OSError, ValueError) as exc:
            raise HTTPException(status_code=422, detail="invalid artifact media") from exc
        return Response(content, media_type="image/webp", headers={"Cache-Control": "private, max-age=86400"})

    @router.post("/artifacts/{artifact_id}/import")
    async def import_artifact_image(request: Request, artifact_id: str):
        device(request)
        try:
            artifact, path = jobs.get_artifact_file(artifact_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="artifact not found") from exc
        mime_type = str(artifact["mime_type"]).lower()
        if mime_type not in {"image/png", "image/jpeg", "image/webp"}:
            raise HTTPException(status_code=422, detail="only PNG, JPEG, and WebP artifacts can be imported as references")
        size = path.stat().st_size
        if size < 1 or size > settings.max_upload_size_bytes:
            raise HTTPException(status_code=413, detail="image exceeds upload limit")
        suffix = path.suffix.lower() or _suffix_for_mime(mime_type)
        try:
            return await run_in_threadpool(
                _save_upload_asset,
                settings,
                jobs,
                filename=f"{artifact_id}{suffix}",
                suffix=suffix,
                content_type=mime_type,
                source_path=path,
                size=size,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @router.get("/artifacts/{artifact_id}/content")
    async def artifact_content(request: Request, artifact_id: str):
        device(request)
        try:
            artifact, path = jobs.get_artifact_file(artifact_id)
            total = int(artifact["size"])
            range_header = request.headers.get("range")
            if not range_header:
                return FileResponse(
                    path,
                    media_type=artifact["mime_type"],
                    headers={"Accept-Ranges": "bytes"},
                )
            start, end = _parse_range(range_header, total)
            headers = {
                "Accept-Ranges": "bytes",
                "Content-Range": f"bytes {start}-{end}/{total}",
                "Content-Length": str(end - start + 1),
            }
            return StreamingResponse(
                _iter_file_range(path, start, end),
                status_code=206,
                media_type=artifact["mime_type"],
                headers=headers,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="artifact not found") from exc
        except ValueError as exc:
            raise HTTPException(status_code=416, detail="invalid range") from exc

    @router.delete("/artifacts/{artifact_id}", status_code=204)
    async def delete_artifact(request: Request, artifact_id: str):
        device(request)
        try:
            jobs.delete_artifact(artifact_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="artifact not found") from exc

    @router.get("/libraries")
    async def library_list(request: Request):
        device(request)
        return {"libraries": [{"id": root.id, "name": root.name, "recursive": root.recursive} for root in libraries.load() if root.enabled]}

    @router.get("/libraries/{library_id}/images")
    async def library_images(request: Request, library_id: str, limit: int = 50, offset: int = 0, search: str = "", refresh: int = 0):
        device(request)
        root = next((item for item in libraries.load() if item.id == library_id and item.enabled), None)
        if root is None:
            raise HTTPException(status_code=404, detail="library not found")
        if offset <= 0 or refresh:
            await run_in_threadpool(_sync_library, jobs, root)
        limit = max(1, min(limit, 200))
        offset = max(0, offset)
        rows = jobs.db.fetchall(
            "SELECT id,relative_path,mime_type,size,mtime FROM library_images WHERE library_id=? AND relative_path LIKE ? ORDER BY mtime DESC, id DESC LIMIT ? OFFSET ?",
            (library_id, f"%{search}%", limit, offset),
        )
        return {"images": [{"id": row["id"], "name": Path(row["relative_path"]).name, "relative_path": row["relative_path"], "mime_type": row["mime_type"], "size": row["size"], "mtime": row["mtime"], "thumbnail_url": f"/api/v1/library-images/{row['id']}/thumbnail", "content_url": f"/api/v1/library-images/{row['id']}/content"} for row in rows]}

    @router.get("/library-images/{image_id}/content")
    async def library_image_content(request: Request, image_id: str):
        device(request)
        row, path = _resolve_library_image(jobs, libraries, image_id)
        return FileResponse(path, media_type=row["mime_type"], headers={"Cache-Control": "private, max-age=3600"})

    @router.post("/library-images/{image_id}/import")
    async def import_library_image(request: Request, image_id: str):
        device(request)
        row, path = _resolve_library_image(jobs, libraries, image_id)
        size = path.stat().st_size
        if size < 1 or size > settings.max_upload_size_bytes:
            raise HTTPException(status_code=413, detail="image exceeds upload limit")
        try:
            return await run_in_threadpool(
                _save_upload_asset,
                settings,
                jobs,
                filename=path.name,
                suffix=path.suffix.lower(),
                content_type=row["mime_type"],
                source_path=path,
                size=size,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @router.get("/library-images/{image_id}/thumbnail")
    async def library_image_thumbnail(request: Request, image_id: str):
        device(request)
        _, path = _resolve_library_image(jobs, libraries, image_id)
        try:
            content = await run_in_threadpool(_library_thumbnail, path, Path(settings.data_dir) / "cache" / "library-thumbnails", image_id)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail="library image not found") from exc
        except (UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning, OSError, ValueError) as exc:
            raise HTTPException(status_code=422, detail="invalid library image") from exc
        return Response(content, media_type="image/webp", headers={"Cache-Control": "private, max-age=3600"})

    app.include_router(router)


def _public_job(job: dict) -> dict:
    result = {key: job.get(key) for key in ("id", "kind", "status", "prompt_id", "error", "created_at", "updated_at", "started_at", "artifacts")}
    payload = job.get("payload") or {}
    result["workflow"] = payload.get("workflow") or ("qwen_edit_2511" if job.get("kind") == "image" else "minimax_h3")
    if isinstance(payload.get("prompt"), str):
        result["prompt"] = payload["prompt"]
    for key in ("width", "height", "frames", "seed", "edit_size_mode", "scale_factor"):
        if payload.get(key) is not None:
            result[key] = payload[key]
    if isinstance(payload.get("reference_asset_ids"), list):
        result["reference_asset_ids"] = payload["reference_asset_ids"]
    if job.get("queue_position") is not None:
        result["queue_position"] = job["queue_position"]
    if job.get("progress") is not None:
        result["progress"] = job["progress"]
    return result


def _suffix_for_mime(mime_type: str) -> str:
    return {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}.get(mime_type, ".png")


def _save_upload_asset(
    settings: Settings,
    jobs: JobService,
    *,
    filename: str,
    suffix: str,
    content_type: str,
    content: bytes | None = None,
    source_path: Path | None = None,
    size: int | None = None,
) -> dict:
    raw = content if content is not None else source_path.read_bytes()  # type: ignore[union-attr]
    width, height = _image_dimensions(raw)
    asset_id = "asset_" + secrets.token_urlsafe(12)
    upload_dir = Path(settings.data_dir) / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)
    target = upload_dir / f"{asset_id}{suffix}"
    if content is not None:
        target.write_bytes(content)
        actual_size = len(content)
    else:
        assert source_path is not None
        shutil.copyfile(source_path, target)
        actual_size = size if size is not None else target.stat().st_size
    jobs.db.execute(
        "INSERT INTO uploads(id,filename,storage_path,mime_type,size,created_at) VALUES(?,?,?,?,?,?)",
        (asset_id, filename[:160], str(target), content_type, actual_size, time.time()),
    )
    return {"id": asset_id, "filename": filename, "mime_type": content_type, "size": actual_size, "width": width, "height": height}


def _iter_file_range(path: Path, start: int, end: int, chunk_size: int = 262144):
    remaining = end - start + 1
    with path.open("rb") as handle:
        handle.seek(start)
        while remaining > 0:
            chunk = handle.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def _image_dimensions(content: bytes) -> tuple[int, int]:
    """Read oriented dimensions from image metadata without decoding pixels."""
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(content)) as image:
                if image.format not in {"PNG", "JPEG", "WEBP"}:
                    raise ValueError("only PNG, JPEG, and WebP images are allowed")
                width, height = image.size
                image.verify()
            with Image.open(BytesIO(content)) as image:
                orientation = image.getexif().get(274, 1)
                if orientation in {5, 6, 7, 8}:
                    width, height = height, width
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise ValueError("image dimensions exceed safety limit") from exc
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("invalid image data") from exc
    if width < 1 or height < 1:
        raise ValueError("invalid image dimensions")
    return int(width), int(height)


def _align_dimension(value: float, multiple: int) -> int:
    return max(multiple, math.floor(value / multiple + 0.5) * multiple)


def _apply_image_workflow_values(values: dict, payload: ImageJobRequest, rows: list) -> None:
    from ..comfy.workflows import (
        build_qwen_21_edit_prompt,
        build_qwen_21_t2i_prompt,
        build_qwen_prompt,
    )

    if payload.workflow == "qwen_edit_2511":
        build_qwen_prompt(values["reference_images"], payload.prompt, seed=payload.seed)
        return
    if payload.workflow == "qwen_image_2_1_8gb_t2i":
        assert payload.width is not None and payload.height is not None
        if payload.width > 2048 or payload.height > 2048:
            raise ValueError("Qwen Image 2.1 dimensions must be at most 2048 pixels")
        if payload.width % 8 or payload.height % 8:
            raise ValueError("Qwen Image 2.1 T2I dimensions must be multiples of 8")
        values.update({"width": payload.width, "height": payload.height})
        build_qwen_21_t2i_prompt(payload.prompt, payload.width, payload.height, seed=payload.seed)
        return

    source_path = Path(rows[0]["storage_path"])
    try:
        source_width, source_height = _image_dimensions(source_path.read_bytes())
    except OSError as exc:
        raise ValueError("reference image is unavailable") from exc
    if payload.edit_size_mode == "scale":
        assert payload.scale_factor is not None
        requested_width = source_width * payload.scale_factor
        requested_height = source_height * payload.scale_factor
    else:
        assert payload.width is not None and payload.height is not None
        requested_width = payload.width
        requested_height = payload.height
        if requested_width > 2048 or requested_height > 2048:
            raise ValueError("Qwen Image 2.1 dimensions must be at most 2048 pixels")

    width = _align_dimension(requested_width, 32)
    height = _align_dimension(requested_height, 32)
    if payload.edit_size_mode == "dimensions":
        expected_height = _align_dimension(payload.width * source_height / source_width, 32)  # type: ignore[operator]
        if height != expected_height:
            raise ValueError("dimensions must preserve the first reference image aspect ratio")
    if width > 2048 or height > 2048:
        raise ValueError("Qwen Image 2.1 dimensions must be at most 2048 pixels")
    values.update({"width": width, "height": height, "edit_size_mode": payload.edit_size_mode})
    if payload.scale_factor is not None:
        values["scale_factor"] = payload.scale_factor
    build_qwen_21_edit_prompt(values["reference_images"], payload.prompt, width, height, seed=payload.seed)


def _parse_range(value: str, total: int) -> tuple[int, int]:
    if not value.startswith("bytes=") or "," in value:
        raise ValueError("invalid range")
    raw = value[6:].strip()
    left, separator, right = raw.partition("-")
    if not separator:
        raise ValueError("invalid range")
    if left:
        start = int(left)
        end = int(right) if right else total - 1
    else:
        length = int(right)
        if length <= 0:
            raise ValueError("invalid range")
        start, end = max(0, total - length), total - 1
    if start < 0 or start >= total or end < start:
        raise ValueError("invalid range")
    return start, min(end, total - 1)


_VIDEO_PRESETS = {
    "portrait_low": (352, 608),
    "landscape_low": (608, 352),
    "square_low": (448, 448),
    "portrait_standard": (480, 864),
    "landscape_standard": (864, 480),
    "square_standard": (640, 640),
}


def _video_dimensions(payload: VideoJobRequest) -> tuple[int, int]:
    if payload.resolution_preset:
        try:
            return _VIDEO_PRESETS[payload.resolution_preset]
        except KeyError as exc:
            raise ValueError("unsupported video resolution preset") from exc
    from ..comfy.workflows import validate_video_dimensions
    return validate_video_dimensions(payload.width, payload.height)


def _resolve_library_image(jobs: JobService, libraries: LibraryService, image_id: str):
    row = jobs.db.fetchone("SELECT * FROM library_images WHERE id=?", (image_id,))
    if row is None:
        raise HTTPException(status_code=404, detail="library image not found")
    root = next((item for item in libraries.load() if item.id == row["library_id"] and item.enabled), None)
    if root is None:
        raise HTTPException(status_code=404, detail="library image not found")
    root_path = Path(root.path).resolve()
    path = Path(row["storage_path"]).resolve()
    if root_path not in path.parents or not path.is_file():
        raise HTTPException(status_code=404, detail="library image not found")
    return row, path


def _cached_thumbnail(path: Path, cache_dir: Path, item_id: str, builder) -> bytes:
    stat = path.stat()
    version = hashlib.sha256(f"webp384-v1:{path}:{stat.st_mtime_ns}:{stat.st_size}".encode("utf-8")).hexdigest()[:20]
    cache_path = cache_dir / f"{item_id}-{version}.webp"
    try:
        return cache_path.read_bytes()
    except FileNotFoundError:
        pass

    content = builder()

    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        temporary = cache_dir / f"{item_id}-{version}-{secrets.token_hex(8)}.tmp"
        try:
            temporary.write_bytes(content)
            os.replace(temporary, cache_path)
        finally:
            temporary.unlink(missing_ok=True)
        for stale in cache_dir.glob(f"{item_id}-*.webp"):
            if stale != cache_path:
                stale.unlink(missing_ok=True)
    except OSError:
        pass
    return content


def _encode_image_thumbnail(image: Image.Image) -> bytes:
    image.thumbnail((384, 384), Image.Resampling.LANCZOS)
    output = BytesIO()
    image.convert("RGBA").save(output, format="WEBP", quality=80)
    return output.getvalue()


def _library_thumbnail(path: Path, cache_dir: Path, image_id: str) -> bytes:
    def build() -> bytes:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(path) as original:
                original.seek(0)
                with ImageOps.exif_transpose(original) as oriented:
                    return _encode_image_thumbnail(oriented)

    return _cached_thumbnail(path, cache_dir, image_id, build)


def _extract_video_frame_webp(path: Path) -> bytes:
    try:
        import cv2

        cap = cv2.VideoCapture(str(path))
        try:
            ok, frame = cap.read()
        finally:
            cap.release()
        if ok and frame is not None:
            rgb = frame[:, :, ::-1]
            with Image.fromarray(rgb) as image:
                return _encode_image_thumbnail(image)
    except Exception:
        pass

    try:
        import imageio.v3 as iio

        frame = iio.imread(path, index=0)
        if frame is not None:
            with Image.fromarray(frame) as image:
                return _encode_image_thumbnail(image)
    except Exception:
        pass

    raise FileNotFoundError("video thumbnail unavailable")


def _artifact_thumbnail(path: Path, cache_dir: Path, artifact_id: str, mime_type: str) -> bytes:
    if str(mime_type).lower().startswith("video/"):
        return _cached_thumbnail(path, cache_dir, artifact_id, lambda: _extract_video_frame_webp(path))
    return _library_thumbnail(path, cache_dir, artifact_id)


def _sync_library(jobs: JobService, root) -> None:
    root_path = Path(root.path).resolve()
    if not root_path.is_dir():
        return
    iterator = root_path.rglob("*") if root.recursive else root_path.glob("*")
    allowed = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
    seen: dict[str, tuple[str, str, str, int, float]] = {}
    for path in iterator:
        try:
            resolved = path.resolve()
            if not resolved.is_file() or root_path not in resolved.parents or resolved.suffix.lower() not in allowed:
                continue
            relative = resolved.relative_to(root_path).as_posix()
            stat = resolved.stat()
            image_id = "libimg_" + hashlib.sha256(f"{root.id}:{relative}".encode("utf-8")).hexdigest()[:24]
            seen[relative] = (image_id, str(resolved), allowed[resolved.suffix.lower()], stat.st_size, stat.st_mtime)
        except OSError:
            continue

    with jobs.db.transaction() as connection:
        existing = {
            row["relative_path"]: (row["id"], row["storage_path"], row["mime_type"], row["size"], row["mtime"])
            for row in connection.execute(
                "SELECT id,relative_path,storage_path,mime_type,size,mtime FROM library_images WHERE library_id=?",
                (root.id,),
            )
        }
        upserts = [
            (image_id, root.id, relative, storage_path, mime_type, size, mtime)
            for relative, (image_id, storage_path, mime_type, size, mtime) in seen.items()
            if existing.get(relative) != (image_id, storage_path, mime_type, size, mtime)
        ]
        if upserts:
            connection.executemany(
                "INSERT INTO library_images(id,library_id,relative_path,storage_path,mime_type,size,mtime) VALUES(?,?,?,?,?,?,?) ON CONFLICT(library_id,relative_path) DO UPDATE SET storage_path=excluded.storage_path,mime_type=excluded.mime_type,size=excluded.size,mtime=excluded.mtime",
                upserts,
            )
        removed_ids = [(existing[rel][0],) for rel in existing if rel not in seen]
        if removed_ids:
            connection.executemany("DELETE FROM library_images WHERE id=?", removed_ids)
