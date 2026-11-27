from __future__ import annotations

import ipaddress
import socket
import time

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from ..libraries.models import LibraryRoot
from ..libraries.service import LibraryService, PathValidationError
from ..security import PairingService, get_or_create_session, require_csrf


class LibraryCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str | None = None
    name: str = Field(min_length=1)
    path: str
    recursive: bool = True
    enabled: bool = True


class LibraryPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, min_length=1)
    path: str | None = None
    recursive: bool | None = None
    enabled: bool | None = None


class PathPayload(BaseModel):
    path: str


def register_admin_routes(app, service: LibraryService, pairing_factory=None, *, public_port: int = 3000) -> None:
    router = APIRouter(prefix="/admin/api")
    pairing: PairingService | None = None

    def get_pairing() -> PairingService:
        nonlocal pairing
        if pairing is None:
            if pairing_factory is None:
                raise HTTPException(status_code=503, detail="pairing service unavailable")
            pairing = pairing_factory()
        return pairing

    @router.get("/session")
    async def session(request: Request, response: Response):
        session_id, csrf, fresh = get_or_create_session(request)
        if fresh:
            response.set_cookie("admin_session", session_id, httponly=True, samesite="strict", secure=False, path="/")
        return {"csrf_token": csrf}

    @router.post("/pairing-code")
    async def pairing_code(request: Request):
        require_csrf(request)
        svc = get_pairing()
        now = time.time()
        code = svc.create_pairing_code(now=now)
        return {"code": code, "ttl_seconds": svc.pairing_ttl, "expires_at": now + svc.pairing_ttl}

    @router.get("/network")
    async def network_info():
        ips = _lan_ipv4_addresses()
        return {"public_port": public_port, "urls": [f"http://{ip}:{public_port}" for ip in ips]}

    @router.get("/devices")
    async def devices():
        return {"devices": [{"id": item["id"], "name": item["name"], "created_at": item["created_at"], "last_seen_at": item["last_seen_at"], "revoked": item["revoked_at"] is not None} for item in get_pairing().list_devices()]}

    @router.delete("/devices/{device_id}", status_code=204)
    async def revoke_device(device_id: str, request: Request):
        require_csrf(request)
        try:
            get_pairing().revoke_device(device_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="device not found") from exc
        return Response(status_code=204)

    @router.get("/filesystem/drives")
    async def drives():
        try:
            return {"drives": service.list_drives()}
        except Exception as exc:
            raise _service_unavailable() from exc

    @router.get("/filesystem/directories")
    async def directories(request: Request, path: str | None = None):
        try:
            return {"directories": service.list_directories(path)}
        except PathValidationError as exc:
            raise _bad_path() from exc
        except Exception as exc:
            raise _service_unavailable() from exc

    @router.post("/filesystem/validate")
    async def validate(request: Request, payload: PathPayload):
        require_csrf(request)
        try:
            path = service.validate_path(payload.path)
            return {"valid": True, "path": path}
        except (PathValidationError, AttributeError, TypeError) as exc:
            raise _bad_path() from exc
        except Exception as exc:
            raise _service_unavailable() from exc

    @router.get("/libraries")
    async def libraries():
        try:
            return {"libraries": [item.to_dict() for item in service.load()]}
        except ValueError as exc:
            raise _invalid_config() from exc
        except Exception as exc:
            raise _service_unavailable() from exc

    @router.post("/libraries", status_code=201)
    async def create_library(request: Request, payload: LibraryCreate):
        require_csrf(request)
        library_id = payload.id or _slugify(payload.name)
        try:
            item = service.create(LibraryRoot(id=library_id, name=payload.name.strip(), path=payload.path, recursive=payload.recursive, enabled=payload.enabled))
            return item.to_dict()
        except PathValidationError as exc:
            raise _bad_path() from exc
        except ValueError as exc:
            if str(exc) == "invalid library configuration":
                raise _invalid_config() from exc
            if str(exc) == "library id already exists":
                raise HTTPException(status_code=409, detail="library id already exists") from exc
            raise HTTPException(status_code=400, detail="invalid library data") from exc
        except Exception as exc:
            raise _service_unavailable() from exc

    @router.patch("/libraries/{library_id}")
    async def patch_library(library_id: str, request: Request, payload: LibraryPatch):
        require_csrf(request)
        changes = {key: value for key, value in payload.model_dump(exclude_unset=True).items() if value is not None}
        try:
            return service.update(library_id, **changes).to_dict()
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="library not found") from exc
        except PathValidationError as exc:
            raise _bad_path() from exc
        except ValueError as exc:
            if str(exc) == "invalid library configuration":
                raise _invalid_config() from exc
            if str(exc) == "library id already exists":
                raise HTTPException(status_code=409, detail="library id already exists") from exc
            raise HTTPException(status_code=400, detail="invalid library data") from exc
        except Exception as exc:
            raise _service_unavailable() from exc

    @router.delete("/libraries/{library_id}", status_code=204)
    async def delete_library(library_id: str, request: Request):
        require_csrf(request)
        try:
            service.delete(library_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="library not found") from exc
        except PathValidationError as exc:
            raise _bad_path() from exc
        except ValueError as exc:
            raise _invalid_config() from exc
        except Exception as exc:
            raise _service_unavailable() from exc
        return Response(status_code=204)

    app.include_router(router)


def _slugify(value: str) -> str:
    import re

    slug = re.sub(r"[^a-z0-9]+", "-", value.casefold()).strip("-")
    return slug or "library"


def _bad_path() -> HTTPException:
    return HTTPException(status_code=400, detail="invalid or inaccessible directory path")


def _invalid_config() -> HTTPException:
    return HTTPException(status_code=422, detail="invalid library configuration")


def _service_unavailable() -> HTTPException:
    return HTTPException(status_code=503, detail="library storage/provider unavailable")


def _lan_ipv4_addresses() -> list[str]:
    ordered: list[str] = []
    seen: set[str] = set()

    def add_candidate(raw: str) -> None:
        try:
            addr = ipaddress.IPv4Address(raw)
        except ValueError:
            return
        if addr.is_loopback or addr.is_link_local or addr.is_unspecified or addr.is_multicast:
            return
        text = str(addr)
        if text not in seen:
            seen.add(text)
            ordered.append(text)

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("10.255.255.255", 1))
            add_candidate(probe.getsockname()[0])
    except OSError:
        pass

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            add_candidate(info[4][0])
    except OSError:
        pass

    return ordered
