"""HTTP routes for the Mini App: the page, one data endpoint per window, health."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import secrets
import time
from collections.abc import AsyncIterator
from pathlib import Path

import aiohttp
from aiohttp import web

from ai_dashboard.agent_actions import (
    IMAGE_TYPES,
    MAX_IMAGE_BYTES,
    RequestError,
    capabilities,
    check,
    staged_images,
    submit,
    sweep_staged,
)
from ai_dashboard.auth import InitDataError, verify_init_data
from ai_dashboard.backups import BACKUPS, register_backups
from ai_dashboard.clients import CLIENTS, register_clients
from ai_dashboard.config import Settings
from ai_dashboard.deployments import DEPLOYMENT_TARGETS, DeploymentService
from ai_dashboard.disk_history import record_forever
from ai_dashboard.logs import read_logs, readable_units
from ai_dashboard.maintenance import CleanupService
from ai_dashboard.package_updates import TIMEOUTS, PackageService
from ai_dashboard.pm_bridge import invoke_pm, register_pm_routes
from ai_dashboard.saved_checks import SavedChecks
from ai_dashboard.security import SECURITY, register_security
from ai_dashboard.service_actions import ServiceControl
from ai_dashboard.sources import CODING_SNAPSHOT_FORMATS, read_snapshot, service_state
from ai_dashboard.task_progress import (
    TaskCloser,
    close_forever,
    deployed_at,
    snapshot_tasks,
    task_progress,
    todo_badges,
)
from ai_dashboard.telegram_api import API_BASE, set_menu_button
from ai_dashboard.tool_updates import ToolService
from ai_dashboard.views import SUB_WINDOWS, VIEW_PROVIDERS, WINDOWS, packages_view

logger = logging.getLogger(__name__)

STATIC_DIR = Path(__file__).with_name("static").resolve()
PAGE = STATIC_DIR / "index.html"
SETTINGS = web.AppKey("settings", Settings)
DEPLOYMENTS = web.AppKey("deployments", DeploymentService)
CLEANUP = web.AppKey("cleanup", CleanupService)
SERVICES = web.AppKey("services", ServiceControl)
PACKAGES = web.AppKey("packages", PackageService)
TOOLS = web.AppKey("tools", ToolService)
CLOSER = web.AppKey("closer", TaskCloser)
_NO_STORE = {"Cache-Control": "no-store"}


def _init_data(request: web.Request) -> str:
    header = request.headers.get("Authorization", "")
    return header[4:].strip() if header.lower().startswith("tma ") else ""


async def page(request: web.Request) -> web.StreamResponse:
    """Serve the dashboard page for a supported window or sub-window."""
    window = request.match_info.get("window", "")
    sub = request.match_info.get("sub")
    path = f"{window}/{sub}" if sub else window
    if path not in WINDOWS and path not in SUB_WINDOWS:
        raise web.HTTPNotFound()
    return web.FileResponse(PAGE, headers=_NO_STORE)


async def static_file(request: web.Request) -> web.StreamResponse:
    """Serve the page's styles and scripts; no-store so a deploy is seen at once."""
    path = (STATIC_DIR / request.match_info["name"]).resolve()
    if not path.is_relative_to(STATIC_DIR) or not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers=_NO_STORE)


async def health(_request: web.Request) -> web.Response:
    """Return the HTTP service liveness response."""
    return web.json_response({"ok": True})


async def window_data(request: web.Request) -> web.Response:
    """Authenticate the owner and return the requested window data."""
    settings = request.app[SETTINGS]
    try:
        viewer = verify_init_data(
            _init_data(request), settings.tokens(), settings.owner_id
        )
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    provider = VIEW_PROVIDERS.get(request.match_info["window"])
    if provider is None:
        return web.json_response({"error": "unknown window"}, status=404)
    view = await provider(settings)
    if view is None:
        return web.json_response({"error": "window not configured"}, status=404)
    if request.match_info["window"] == "coding":
        tasks = snapshot_tasks(view)
        if tasks:
            deployments = await request.app[DEPLOYMENTS].state()
            view = {
                **view,
                "task_progress": await task_progress(
                    tasks, deployments, request.app[CLOSER]
                ),
            }
    if request.match_info["window"] == "pm":
        view = {
            **view,
            "editing": await invoke_pm(settings.pm_command, {"action": "read"}),
            "task_badges": await _task_badges(request.app, settings),
        }
    if request.match_info["window"] == "ops":
        view = {
            **view,
            "service_control": await request.app[SERVICES].state(
                view.get("agents", []),
                (view.get("resources") or {}).get("uptime_seconds"),
            ),
            "cleanup": request.app[CLEANUP].state(),
            "packages": packages_view(request.app[PACKAGES].state()),
            "backups": await request.app[BACKUPS].state(),
            "security": request.app[SECURITY].state(),
            "clients": request.app[CLIENTS].state(),
            "ai_tools": request.app[TOOLS].state(),
            "deployments": await request.app[DEPLOYMENTS].state(),
        }
    return web.json_response({**view, "opened_from": viewer.bot}, headers=_NO_STORE)


MAX_ACTION_BODY_BYTES = 4096
# One image plus its multipart headers. aiohttp's client_max_size is set to
# this (build_app); multipart bodies are not capped by it, so _receive_image
# counts the bytes itself.
MAX_UPLOAD_BYTES = MAX_IMAGE_BYTES + 64 * 1024
UPLOAD_TIMEOUT_SECONDS = 60
_UPLOAD_CHUNK = 64 * 1024


class _UploadError(Exception):
    """An upload the server keeps no part of; the message is for the owner."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _staging(settings: Settings) -> Path:
    """Where uploaded images wait for the task that takes them."""
    return settings.state_dir / "uploads"


async def _receive_image(request: web.Request, directory: Path) -> str:
    """Stream the single image part to disk in chunks; return its upload id.

    The bytes are never parsed or executed: only the declared type sets the
    suffix, and the coding agent checks the image itself.
    """
    if not request.content_type.startswith("multipart/"):
        raise _UploadError(400, "expected a multipart image upload")
    try:
        reader = await request.multipart()
        part = await reader.next()
    except ValueError as error:  # a multipart body without its boundary
        raise _UploadError(400, "expected a multipart image upload") from error
    if not isinstance(part, aiohttp.BodyPartReader) or part.name != "image":
        raise _UploadError(400, 'expected one image field named "image"')
    mime = part.headers.get("Content-Type", "").split(";")[0].strip().lower()
    suffix = IMAGE_TYPES.get(mime)
    if suffix is None:
        raise _UploadError(415, "images must be PNG, JPEG, WebP or GIF")
    directory.mkdir(parents=True, exist_ok=True)
    upload_id = secrets.token_hex(8)
    partial = directory / f".{upload_id}.part"
    size = 0
    try:
        with partial.open("wb") as handle:
            while chunk := await part.read_chunk(_UPLOAD_CHUNK):
                size += len(chunk)
                if size > MAX_IMAGE_BYTES:
                    raise _UploadError(413, "image larger than 5 MB")
                handle.write(chunk)
        if size == 0:
            raise _UploadError(400, "the image is empty")
        partial.replace(directory / f"{upload_id}{suffix}")
    finally:
        # Also covers a refused, failed or timed-out upload: nothing is kept.
        partial.unlink(missing_ok=True)
    return upload_id


async def image_upload(request: web.Request) -> web.Response:
    """Owner-only: keep one image until the task that takes it is made.

    The page sends each image before its task; the returned id goes in the
    create_task request. An image no task takes within an hour is deleted.
    """
    settings = request.app[SETTINGS]
    try:
        verify_init_data(_init_data(request), settings.tokens(), settings.owner_id)
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    bot = settings.bot("coding")
    if bot is None or bot.inbox_dir is None:
        return web.json_response({"error": "coding agent not configured"}, status=404)
    if (request.content_length or 0) > MAX_UPLOAD_BYTES:
        return web.json_response(
            {"error": "image too large"}, status=413, headers=_NO_STORE
        )
    directory = _staging(settings)
    sweep_staged(directory, time.time())
    try:
        upload_id = await asyncio.wait_for(
            _receive_image(request, directory), UPLOAD_TIMEOUT_SECONDS
        )
    except TimeoutError:
        return web.json_response(
            {"error": f"the upload took longer than {UPLOAD_TIMEOUT_SECONDS} s"},
            status=408,
            headers=_NO_STORE,
        )
    except _UploadError as refused:
        return web.json_response(
            {"error": refused.message}, status=refused.status, headers=_NO_STORE
        )
    return web.json_response({"id": upload_id}, status=201, headers=_NO_STORE)


async def coding_action(request: web.Request) -> web.Response:
    """Queue a setup change for the coding agent; the page polls for the result.

    The agent re-validates and runs it (see ai_dashboard/agent_actions.py).
    """
    settings = request.app[SETTINGS]
    try:
        viewer = verify_init_data(
            _init_data(request), settings.tokens(), settings.owner_id
        )
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    bot = settings.bot("coding")
    if bot is None or bot.inbox_dir is None:
        return web.json_response({"error": "coding agent not configured"}, status=404)
    if (request.content_length or 0) > MAX_ACTION_BODY_BYTES:
        return web.json_response({"error": "request too large"}, status=413)
    try:
        body = json.loads(await request.text())
    except ValueError as error:
        return web.json_response({"error": f"bad request: {error}"}, status=400)
    # The coding agent's own snapshot, not the request, decides which tools and
    # providers a setup request may name; an old or broken snapshot keeps the
    # legacy codex/claude allowlist.
    snapshot = None
    if bot.snapshot_file is not None:
        snapshot, _ = await asyncio.to_thread(
            read_snapshot, bot.snapshot_file, CODING_SNAPSHOT_FORMATS
        )
    try:
        action, args = check(body, capabilities(snapshot))
    except RequestError as error:
        return web.json_response({"error": f"bad request: {error}"}, status=400)
    images: list[Path] = []
    if action == "create_task" and args["images"]:
        images = staged_images(_staging(settings), args["images"]) or []
        if not images:
            return web.json_response(
                {"error": "an image is missing or was already used; add it again"},
                status=400,
            )
    state = await service_state(bot.service)
    if state != "active":
        return web.json_response(
            {"error": f"the coding agent is {state}; try again once it runs"},
            status=503,
        )
    try:
        request_id = await asyncio.to_thread(
            submit, bot.inbox_dir, action, args, viewer.bot, images
        )
    except RequestError as error:
        return web.json_response({"error": str(error)}, status=400)
    logger.info("Coding action %s requested from the %s bot", action, viewer.bot)
    return web.json_response({"id": request_id}, status=202, headers=_NO_STORE)


async def cleanup_action(request: web.Request) -> web.Response:
    """Start a disk cleanup for the owner; the page polls the Ops window for it.

    The request carries no options: the cleanup set is fixed by ai-cleanup.
    """
    settings = request.app[SETTINGS]
    try:
        viewer = verify_init_data(
            _init_data(request), settings.tokens(), settings.owner_id
        )
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    if not request.app[CLEANUP].start_run(viewer.bot):
        return web.json_response(
            {"error": "a cleanup is already running"}, status=409, headers=_NO_STORE
        )
    return web.json_response({"started": True}, status=202, headers=_NO_STORE)


async def packages_action(request: web.Request) -> web.Response:
    """Owner-only start of a package check or upgrade; the page polls for it."""
    settings = request.app[SETTINGS]
    try:
        viewer = verify_init_data(
            _init_data(request), settings.tokens(), settings.owner_id
        )
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    try:
        payload = await request.json()
    except ValueError:
        payload = None
    expected = 'expected {"action": "check" or "upgrade"}'
    if not isinstance(payload, dict) or set(payload) != {"action"}:
        return web.json_response({"error": expected}, status=400, headers=_NO_STORE)
    action = payload["action"]
    if not isinstance(action, str) or action not in TIMEOUTS:
        return web.json_response({"error": expected}, status=400, headers=_NO_STORE)
    service = request.app[PACKAGES]
    refused = service.refusal(action)
    if refused:
        return web.json_response({"error": refused}, status=409, headers=_NO_STORE)
    if not service.start(action, viewer.bot):
        return web.json_response(
            {"error": service.refusal(action) or "a package run is already active"},
            status=409,
            headers=_NO_STORE,
        )
    return web.json_response({"started": action}, status=202, headers=_NO_STORE)


async def tools_action(request: web.Request) -> web.Response:
    """Owner-only start of an AI tools check or one tool's update."""
    settings = request.app[SETTINGS]
    try:
        viewer = verify_init_data(
            _init_data(request), settings.tokens(), settings.owner_id
        )
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    try:
        payload = await request.json()
    except ValueError:
        payload = None
    tools = request.app[TOOLS]
    if payload == {"action": "check"}:
        started = tools.start_check(viewer.bot)
    elif (
        isinstance(payload, dict)
        and set(payload) == {"action", "tool"}
        and payload["action"] == "update"
        and isinstance(payload["tool"], str)
        and payload["tool"] in tools.known_tools()
    ):
        started = tools.start_update(payload["tool"], viewer.bot)
    else:
        expected = 'expected {"action": "check"} or {"action": "update", "tool": name}'
        return web.json_response({"error": expected}, status=400, headers=_NO_STORE)
    if not started:
        return web.json_response(
            {"error": "an AI tools run is already active"},
            status=409,
            headers=_NO_STORE,
        )
    return web.json_response({"started": True}, status=202, headers=_NO_STORE)


async def _task_badges(app: web.Application, settings: Settings) -> dict:
    """Stage of the task made from each todo, read from the coding agent."""
    provider = VIEW_PROVIDERS.get("coding")
    tasks = snapshot_tasks(await provider(settings)) if provider else []
    if not tasks:
        return {}
    return todo_badges(tasks, await deployed_at(tasks, await app[DEPLOYMENTS].state()))


async def logs_data(request: web.Request) -> web.Response:
    """Owner-only recent journal lines for one monitored unit."""
    settings = request.app[SETTINGS]
    try:
        verify_init_data(_init_data(request), settings.tokens(), settings.owner_id)
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    units = readable_units(settings)
    # No unit given: the first one, so the card can open without a choice.
    unit = request.query.get("unit") or (units[0] if units else "")
    if unit not in units:
        return web.json_response(
            {"error": "unknown unit", "units": units}, status=400, headers=_NO_STORE
        )
    errors_only = request.query.get("errors") == "1"
    result = await read_logs(unit, errors_only, settings.tokens().values())
    return web.json_response({**result, "units": units}, headers=_NO_STORE)


async def restart_action(request: web.Request) -> web.Response:
    """Owner-only restart of one whitelisted service (queued, answers at once)."""
    settings = request.app[SETTINGS]
    try:
        viewer = verify_init_data(
            _init_data(request), settings.tokens(), settings.owner_id
        )
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    try:
        payload = await request.json()
    except ValueError:
        payload = None
    if not isinstance(payload, dict) or set(payload) != {"service"}:
        return web.json_response({"error": 'expected {"service": name}'}, status=400)
    service = payload["service"]
    if not isinstance(service, str):
        return web.json_response({"error": 'expected {"service": name}'}, status=400)
    result = await request.app[SERVICES].restart(service, viewer.bot)
    if not result.get("ok"):
        status = 400 if "unknown service" in result.get("error", "") else 502
        return web.json_response(result, status=status, headers=_NO_STORE)
    return web.json_response(result, status=202, headers=_NO_STORE)


async def service_action(request: web.Request) -> web.Response:
    """Owner-only IPTV start/stop; require explicit stop confirmation."""
    settings = request.app[SETTINGS]
    try:
        viewer = verify_init_data(
            _init_data(request), settings.tokens(), settings.owner_id
        )
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    try:
        payload = await request.json()
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        return web.json_response({"error": "expected service action"}, status=400)
    action = payload.get("action")
    expected = (
        {"service", "action", "confirm"} if action == "stop" else {"service", "action"}
    )
    if (
        set(payload) != expected
        or action not in ("start", "stop")
        or payload.get("service") != "iptv-proxy"
        or (action == "stop" and payload.get("confirm") != "stop")
    ):
        return web.json_response(
            {"error": "invalid service action or confirmation"}, status=400
        )
    result = await request.app[SERVICES].change("iptv-proxy", action, viewer.bot)
    return web.json_response(
        result, status=200 if result.get("ok") else 502, headers=_NO_STORE
    )


def _running_work(app: web.Application) -> str | None:
    """What the dashboard itself is running that a reboot would interrupt."""
    if app[BACKUPS].running:
        return "a backup"
    if app[PACKAGES].running:
        return f"a package {app[PACKAGES].running}"
    if app[PACKAGES].unsettled_upgrade():
        return "a package upgrade with an unknown outcome"
    if app[CLEANUP].running:
        return "a disk cleanup"
    if app[TOOLS].running:
        return "an AI tools run"
    return None


async def reboot_action(request: web.Request) -> web.Response:
    """Owner-only server reboot (queued, answers at once).

    The body must be exactly {"confirm": "reboot"}, so a stray or replayed
    POST meant for another endpoint can never reboot the server.
    """
    settings = request.app[SETTINGS]
    try:
        viewer = verify_init_data(
            _init_data(request), settings.tokens(), settings.owner_id
        )
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    try:
        payload = await request.json()
    except ValueError:
        payload = None
    if payload != {"confirm": "reboot"}:
        return web.json_response(
            {"error": 'expected {"confirm": "reboot"}'}, status=400, headers=_NO_STORE
        )
    running = _running_work(request.app)
    if running:
        return web.json_response(
            {"error": f"{running} is running"}, status=409, headers=_NO_STORE
        )
    result = await request.app[SERVICES].reboot(viewer.bot)
    if not result.get("ok"):
        status = 409 if result.get("busy") else 502
        return web.json_response(result, status=status, headers=_NO_STORE)
    return web.json_response(result, status=202, headers=_NO_STORE)


async def rollback_action(request: web.Request) -> web.Response:
    """Authenticate and queue a fixed-target rollback outside this service."""
    settings = request.app[SETTINGS]
    try:
        verify_init_data(_init_data(request), settings.tokens(), settings.owner_id)
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    try:
        payload = await request.json()
        if (
            not isinstance(payload, dict)
            or set(payload) != {"target", "expected_commit"}
            or payload["target"] not in DEPLOYMENT_TARGETS
            or not isinstance(payload["expected_commit"], str)
            or not 7 <= len(payload["expected_commit"]) <= 64
        ):
            raise ValueError("Invalid rollback request")
    except (ValueError, UnicodeDecodeError, TypeError):
        return web.json_response(
            {"error": "Invalid rollback request"}, status=400, headers=_NO_STORE
        )
    result = await request.app[DEPLOYMENTS].rollback(
        payload["target"], payload["expected_commit"]
    )
    status = 202 if result.get("ok") else 409 if result.get("conflict") else 503
    return web.json_response(result, status=status, headers=_NO_STORE)


async def deploy_action(request: web.Request) -> web.Response:
    """Owner-only: queue a deployment of the latest main for one fixed target."""
    settings = request.app[SETTINGS]
    try:
        verify_init_data(_init_data(request), settings.tokens(), settings.owner_id)
    except InitDataError as error:
        return web.json_response(
            {"error": error.reason}, status=error.status, headers=_NO_STORE
        )
    try:
        payload = await request.json()
    except (ValueError, UnicodeDecodeError):
        payload = None
    if (
        not isinstance(payload, dict)
        or set(payload) != {"target"}
        or payload["target"] not in DEPLOYMENT_TARGETS
    ):
        return web.json_response(
            {"error": "Invalid deployment request"}, status=400, headers=_NO_STORE
        )
    result = await request.app[DEPLOYMENTS].deploy(payload["target"])
    status = 202 if result.get("ok") else 409 if result.get("conflict") else 503
    return web.json_response(result, status=status, headers=_NO_STORE)


async def _point_menu_buttons(settings: Settings, api_base: str) -> None:
    """Point every bot's menu button at its window; retry a few times at boot."""
    async with aiohttp.ClientSession() as session:
        pending = list(settings.bots)
        for attempt in range(3):
            results = [
                await set_menu_button(
                    session,
                    bot,
                    settings.owner_id,
                    f"{settings.public_url}/{bot.menu_path}",
                    api_base,
                )
                for bot in pending
            ]
            pending = [bot for bot, ok in zip(pending, results) if not ok]
            if not pending:
                return
            await asyncio.sleep(10 * (attempt + 1))


def build_app(
    settings: Settings,
    set_buttons: bool = True,
    api_base: str = API_BASE,
    record_disk: bool = True,
    refresh_cleanup: bool | None = None,
) -> web.Application:
    """Register dashboard routes and optional background startup work."""
    app = web.Application(client_max_size=MAX_UPLOAD_BYTES)
    app[SETTINGS] = settings
    app[DEPLOYMENTS] = DeploymentService(settings.deployment_command)
    saved = SavedChecks(settings.saved_checks_file)
    app[CLEANUP] = CleanupService(settings.cleanup_command, saved)
    app[SERVICES] = ServiceControl(settings.service_command)
    app[PACKAGES] = PackageService(settings.packages_command, saved)
    app[TOOLS] = ToolService(settings.tools_command, saved)
    app[CLOSER] = TaskCloser(settings.pm_command, saved)
    register_pm_routes(app, settings)
    register_backups(app, settings)
    register_security(app, settings)
    register_clients(app, settings)
    app.router.add_get("/healthz", health)
    # Before /api/{window}: aiohttp matches routes in order.
    app.router.add_get("/api/ops/logs", logs_data)
    app.router.add_get("/api/{window}", window_data)
    app.router.add_post("/api/ops/cleanup", cleanup_action)
    app.router.add_post("/api/ops/rollback", rollback_action)
    app.router.add_post("/api/ops/deploy", deploy_action)
    app.router.add_post("/api/ops/restart", restart_action)
    app.router.add_post("/api/ops/service", service_action)
    app.router.add_post("/api/ops/reboot", reboot_action)
    app.router.add_post("/api/ops/packages", packages_action)
    app.router.add_post("/api/ops/tools", tools_action)

    app.router.add_post("/api/coding/actions", coding_action)
    app.router.add_post("/api/coding/images", image_upload)
    app.router.add_get("/static/{name:.+}", static_file)
    app.router.add_get("/", page)
    app.router.add_get("/{window}", page)
    app.router.add_get("/{window}/{sub}", page)

    async def menu_buttons(_app: web.Application) -> AsyncIterator[None]:
        task = asyncio.create_task(_point_menu_buttons(settings, api_base))
        yield
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    async def disk_recorder(_app: web.Application) -> AsyncIterator[None]:
        task = asyncio.create_task(record_forever(settings.disk_history_file))
        yield
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    if set_buttons:
        app.cleanup_ctx.append(menu_buttons)

    async def stop_cleanup(_app: web.Application) -> None:
        await app[CLEANUP].close()
        await app[PACKAGES].close()
        await app[TOOLS].close()
        await app[DEPLOYMENTS].close()

    app.on_cleanup.append(stop_cleanup)

    async def reconcile_packages(_app: web.Application) -> None:
        # Read-only: settles an upgrade that was in flight at the last shutdown.
        app[PACKAGES].start_reconcile()

    app.on_startup.append(reconcile_packages)

    async def cleanup_reports(_app: web.Application) -> AsyncIterator[None]:
        task = asyncio.create_task(app[CLEANUP].refresh_forever())
        yield
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    async def todo_closer(_app: web.Application) -> AsyncIterator[None]:
        async def read_tasks() -> list:
            return snapshot_tasks(await VIEW_PROVIDERS["coding"](settings))

        task = asyncio.create_task(
            close_forever(read_tasks, app[DEPLOYMENTS].state, app[CLOSER])
        )
        yield
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    if record_disk:
        app.cleanup_ctx.append(disk_recorder)
        app.cleanup_ctx.append(todo_closer)
    # Background work follows record_disk unless set explicitly (tests: off).
    if record_disk if refresh_cleanup is None else refresh_cleanup:
        app.cleanup_ctx.append(cleanup_reports)
    return app
