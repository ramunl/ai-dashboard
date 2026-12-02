import asyncio
import json
import logging
import tempfile
import threading
import time
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from ai_dashboard import server, sources
from ai_dashboard.auth import sign_init_data
from ai_dashboard.config import BotSource, Settings
from ai_dashboard.task_progress import close_forever
from ai_dashboard.telegram_api import set_menu_button

OWNER = 777
TOKEN = "111:CODING"
BOT = BotSource("coding", TOKEN, "ai-coding-agent", "coding")


def _settings(snapshot_file: Path) -> Settings:
    return Settings(
        public_url="https://1-2-3-4.sslip.io:8443",
        host="127.0.0.1",
        port=8787,
        owner_id=OWNER,
        bots=(BotSource("coding", TOKEN, "ai-coding-agent", "coding", snapshot_file),),
        # Never read or write the real /var/lib/ai-dashboard from tests.
        state_dir=snapshot_file.parent,
    )


def _auth(token: str = TOKEN, user_id: int = OWNER) -> dict:
    init = sign_init_data(
        {"auth_date": str(int(time.time())), "user": json.dumps({"id": user_id})}, token
    )
    return {"Authorization": "tma " + init}


class RouteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.snapshot = Path(tempfile.mkdtemp()) / "snapshot.json"
        self.snapshot.write_text(
            json.dumps({"format": 1, "updated_at": time.time(), "queue": [{"id": 1}]})
        )
        app = server.build_app(
            _settings(self.snapshot), set_buttons=False, record_disk=False
        )
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.service = patch.object(
            sources, "service_state", AsyncMock(return_value="active")
        )
        self.service.start()

    async def asyncTearDown(self) -> None:
        self.service.stop()
        await self.client.close()

    async def _assert_git_responsiveness(self, origin: str, commit: str) -> None:
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        release = threading.Event()
        closed = asyncio.Event()
        task = {
            "id": "slow-task",
            "repo": "ai-dashboard",
            "stage": "done",
            "merged_at": 100,
            "merge_commit": "f" * 40,
            "todo": "project:todo",
        }
        deployments = {
            "ok": True,
            "targets": [
                {
                    "name": "ai-dashboard",
                    "status": "healthy",
                    "current": {"commit": commit * 40, "verified_at": 200},
                }
            ],
        }

        def slow_git(*args, **kwargs):
            loop.call_soon_threadsafe(entered.set)
            release.wait(5)
            return Mock(returncode=0)

        async def close_tasks(tasks, deployed):
            self.assertEqual(tasks, [task])
            self.assertEqual(deployed, {"slow-task": 200})
            closed.set()

        closer = self.client.app[server.CLOSER]
        with (
            patch.dict(
                server.VIEW_PROVIDERS,
                {
                    "coding": AsyncMock(return_value={"snapshot": {"tasks": [task]}}),
                    "pm": AsyncMock(return_value={}),
                },
            ),
            patch.object(
                self.client.app[server.DEPLOYMENTS],
                "state",
                AsyncMock(return_value=deployments),
            ),
            patch.object(closer, "close_finished", side_effect=close_tasks),
            patch.object(server, "invoke_pm", AsyncMock(return_value={"ok": True})),
            patch(
                "ai_dashboard.task_progress.subprocess.run", side_effect=slow_git
            ) as git,
        ):

            async def request(window):
                return await self.client.get("/api/" + window, headers=_auth())

            def start(which):
                if which == "closer":
                    return asyncio.create_task(
                        close_forever(
                            AsyncMock(return_value=[task]),
                            AsyncMock(return_value=deployments),
                            closer,
                            interval=3600,
                        )
                    )
                return asyncio.create_task(request(which))

            pending = {origin: start(origin)}
            try:
                await asyncio.wait_for(entered.wait(), 1)
                for path in ("/healthz", "/api/tokens"):
                    response = await asyncio.wait_for(
                        self.client.get(path, headers=_auth()), 1
                    )
                    self.assertEqual(response.status, 200)
                    await response.read()
                self.assertFalse(pending[origin].done())
                self.assertFalse(closed.is_set())
                # All three consumers share the outstanding check and its result.
                for other in {"coding", "pm", "closer"} - {origin}:
                    pending[other] = start(other)
                await asyncio.sleep(0.05)
                self.assertEqual(git.call_count, 1)
                self.assertTrue(all(not work.done() for work in pending.values()))
                release.set()
                coding = await asyncio.wait_for(pending["coding"], 1)
                pm = await asyncio.wait_for(pending["pm"], 1)
                self.assertEqual(
                    (await coding.json())["task_progress"]["deployed"],
                    {"slow-task": 200},
                )
                self.assertEqual(
                    (await pm.json())["task_badges"], {"project:todo": "deployed"}
                )
                await asyncio.wait_for(closed.wait(), 1)
                again = await request("coding")
                await again.read()
                self.assertEqual(git.call_count, 1)
            finally:
                release.set()
                for work in pending.values():
                    work.cancel()
                await asyncio.gather(*pending.values(), return_exceptions=True)

    async def test_slow_coding_git_keeps_server_responsive(self) -> None:
        await self._assert_git_responsiveness("coding", "a")

    async def test_slow_pm_git_keeps_server_responsive(self) -> None:
        await self._assert_git_responsiveness("pm", "b")

    async def test_slow_closer_git_keeps_server_responsive(self) -> None:
        await self._assert_git_responsiveness("closer", "c")

    async def test_rollback_requires_owner_signature_and_post(self) -> None:
        route = "/api/ops/rollback"
        payload = {"target": "ai-pm-agent", "expected_commit": "a" * 40}
        self.assertEqual((await self.client.post(route, json=payload)).status, 401)
        response = await self.client.post(route, json=payload, headers=_auth(user_id=1))
        self.assertEqual(response.status, 403)
        self.assertEqual((await self.client.get(route, headers=_auth())).status, 405)

    async def test_rollback_rejects_unapproved_target_and_options(self) -> None:
        service = self.client.app[server.DEPLOYMENTS]
        with patch.object(service, "rollback", AsyncMock()) as invoke:
            for payload in (
                {"target": "/tmp/custom", "expected_commit": "a" * 40},
                {"target": "ai-pm-agent", "expected_commit": "a" * 40, "ref": "main"},
            ):
                response = await self.client.post(
                    "/api/ops/rollback", json=payload, headers=_auth()
                )
                self.assertEqual(response.status, 400)
            invoke.assert_not_awaited()

    async def test_deploy_requires_the_owner_and_a_fixed_target(self) -> None:
        route = "/api/ops/deploy"
        payload = {"target": "ai-pm-agent"}
        service = self.client.app[server.DEPLOYMENTS]
        with patch.object(service, "deploy", AsyncMock()) as invoke:
            self.assertEqual((await self.client.post(route, json=payload)).status, 401)
            response = await self.client.post(
                route, json=payload, headers=_auth(user_id=1)
            )
            self.assertEqual(response.status, 403)
            self.assertEqual(
                (await self.client.get(route, headers=_auth())).status, 405
            )
            for bad in (
                {"target": "/tmp/custom"},
                {"target": "ai-pm-agent", "ref": "feature"},
                {"target": ["ai-pm-agent"]},
                {},
                "ai-pm-agent",
            ):
                response = await self.client.post(route, json=bad, headers=_auth())
                self.assertEqual(response.status, 400, bad)
            invoke.assert_not_awaited()

    async def test_deploy_queued_and_conflict_responses(self) -> None:
        service = self.client.app[server.DEPLOYMENTS]
        answers = [
            {"ok": True, "status": "queued"},
            {"ok": False, "conflict": True, "error": "Already running"},
        ]
        with patch.object(service, "deploy", AsyncMock(side_effect=answers)) as invoke:
            payload = {"target": "home-proxy-gateway"}
            response = await self.client.post(
                "/api/ops/deploy", json=payload, headers=_auth()
            )
            self.assertEqual(response.status, 202)
            response = await self.client.post(
                "/api/ops/deploy", json=payload, headers=_auth()
            )
            self.assertEqual(response.status, 409)
            invoke.assert_awaited_with("home-proxy-gateway")

    async def test_rollback_queued_and_conflict_responses(self) -> None:
        service = self.client.app[server.DEPLOYMENTS]
        payload = {"target": "ai-dashboard", "expected_commit": "a" * 40}
        with patch.object(
            service,
            "rollback",
            AsyncMock(
                side_effect=[
                    {"ok": True, "status": "queued"},
                    {"ok": False, "conflict": True, "error": "Already running"},
                ]
            ),
        ):
            response = await self.client.post(
                "/api/ops/rollback", json=payload, headers=_auth()
            )
            self.assertEqual(response.status, 202)
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            response = await self.client.post(
                "/api/ops/rollback", json=payload, headers=_auth()
            )
            self.assertEqual(response.status, 409)
            self.assertEqual((await response.json())["error"], "Already running")

    async def test_data_requires_signature(self) -> None:
        self.assertEqual((await self.client.get("/api/coding")).status, 401)
        response = await self.client.get("/api/coding", headers=_auth("999:X"))
        self.assertEqual(response.status, 401)

    async def test_data_rejects_other_user(self) -> None:
        response = await self.client.get("/api/coding", headers=_auth(user_id=1))
        self.assertEqual(response.status, 403)

    async def test_owner_gets_window_data(self) -> None:
        response = await self.client.get("/api/coding", headers=_auth())
        body = await response.json()
        self.assertEqual(response.status, 200)
        self.assertEqual(body["snapshot"]["queue"], [{"id": 1}])
        self.assertEqual(body["opened_from"], "coding")
        self.assertIsNone(body["problem"])
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    async def test_tokens_auth_and_normalized_data(self) -> None:
        for headers, status in (
            ({}, 401),
            (_auth("999:X"), 401),
            (_auth(user_id=1), 403),
        ):
            response = await self.client.get("/api/tokens", headers=headers)
            self.assertEqual(response.status, status)
        response = await self.client.get("/api/tokens", headers=_auth())
        self.assertEqual(response.status, 200)
        body = await response.json()
        self.assertFalse(body["available"])
        self.assertNotIn("snapshot", body)
        self.assertNotIn("queue", body)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.snapshot.write_text(
            json.dumps(
                {
                    "format": 2,
                    "updated_at": time.time(),
                    "secret": "PRIVATE",
                    "token_usage": {
                        "window_days": 90,
                        "days": [
                            {
                                "date": datetime.now(UTC).date().isoformat(),
                                "usage": [
                                    {
                                        "role": "planner",
                                        "tool": "codex",
                                        "calls": 1,
                                        "unknown": 0,
                                        "tokens": 42,
                                    }
                                ],
                            }
                        ],
                    },
                }
            )
        )
        response = await self.client.get("/api/tokens", headers=_auth())
        body = await response.json()
        self.assertTrue(body["available"])
        self.assertEqual(body["totals"][0]["tokens"], 42)
        self.assertNotIn("PRIVATE", json.dumps(body))
        self.assertEqual((await self.client.get("/tokens")).status, 200)
        self.assertEqual(
            (await self.client.post("/api/tokens", headers=_auth())).status, 405
        )

    async def test_unknown_window(self) -> None:
        self.assertEqual(
            (await self.client.get("/api/nope", headers=_auth())).status, 404
        )
        self.assertEqual((await self.client.get("/nope")).status, 404)

    async def test_pm_window_without_pm_bot_is_not_configured(self) -> None:
        self.assertEqual((await self.client.get("/pm")).status, 200)
        response = await self.client.get("/api/pm", headers=_auth())
        self.assertEqual(response.status, 404)
        self.assertEqual((await response.json())["error"], "window not configured")

    async def test_page_served_for_root_and_windows(self) -> None:
        for path in ("/", "/coding"):
            response = await self.client.get(path)
            self.assertEqual(response.status, 200)
            self.assertIn("telegram-web-app.js", await response.text())

    async def test_page_assets_served_without_caching(self) -> None:
        for path in (
            "/static/styles.css",
            "/static/js/app.js",
            "/static/vendor/telegram-web-app.js",
        ):
            response = await self.client.get(path)
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers["Cache-Control"], "no-store")

    async def test_static_does_not_leave_its_directory(self) -> None:
        for path in ("/static/nope.js", "/static/..%2Fserver.py", "/static/js"):
            self.assertEqual((await self.client.get(path)).status, 404)

    async def test_health(self) -> None:
        self.assertEqual(await (await self.client.get("/healthz")).json(), {"ok": True})


class MenuButtonTests(unittest.IsolatedAsyncioTestCase):
    async def _fake_telegram(self, reply: dict):
        calls = []

        async def handler(request: web.Request) -> web.Response:
            calls.append((request.match_info["token"], await request.json()))
            return web.json_response(reply)

        app = web.Application()
        app.router.add_post("/bot{token}/setChatMenuButton", handler)
        fake = TestServer(app)
        await fake.start_server()
        self.addAsyncCleanup(fake.close)
        return str(fake.make_url("")).rstrip("/"), calls

    async def test_points_button_at_window_url(self) -> None:
        base, calls = await self._fake_telegram({"ok": True})
        async with aiohttp.ClientSession() as session:
            ok = await set_menu_button(session, BOT, OWNER, "https://h/coding", base)
        self.assertTrue(ok)
        token, payload = calls[0]
        self.assertEqual(token, TOKEN)
        self.assertEqual(payload["chat_id"], OWNER)
        self.assertEqual(payload["menu_button"]["web_app"]["url"], "https://h/coding")

    async def test_failure_is_logged_without_leaking_token(self) -> None:
        async with aiohttp.ClientSession() as session:
            with self.assertLogs("ai_dashboard.telegram_api", logging.WARNING) as logs:
                ok = await set_menu_button(
                    session, BOT, OWNER, "https://h/", "http://127.0.0.1:9"
                )
        self.assertFalse(ok)
        self.assertNotIn(TOKEN, "\n".join(logs.output))

    async def test_api_error_reported(self) -> None:
        base, _ = await self._fake_telegram(
            {"ok": False, "description": "chat not found"}
        )
        async with aiohttp.ClientSession() as session:
            with self.assertLogs("ai_dashboard.telegram_api", logging.WARNING) as logs:
                ok = await set_menu_button(session, BOT, OWNER, "https://h/", base)
        self.assertFalse(ok)
        self.assertIn("chat not found", "\n".join(logs.output))


class LauncherRouteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        from ai_dashboard import views

        snapshot = Path(tempfile.mkdtemp()) / "snapshot.json"
        snapshot.write_text(
            json.dumps(
                {
                    "format": 1,
                    "updated_at": time.time(),
                    "queue": [],
                    "running": {"branch": "feature/x", "phase": "Polling CI"},
                    "project": {"name": "channel-cast"},
                }
            )
        )
        states = {
            "ai-coding-agent": "active",
            "ai-pm-agent": "active",
            "ai-ops-agent": "failed",
        }

        async def fake_status(unit: str) -> dict:
            return {
                "unit": unit,
                "load_state": "loaded",
                "state": states[unit],
                "sub_state": "",
                "restarts": 0,
                "since": "",
            }

        resources = {
            "hostname": "vps",
            "cpus": 1,
            "load": [0.1, 0.1, 0.1],
            "memory": {"total": 1000, "available": 500},
            "disk": {"total": 1000, "used": 500, "free": 500},
            "uptime_seconds": 60,
        }
        self.patches = [
            patch.object(views, "unit_status", side_effect=fake_status),
            patch.object(views, "recent_errors", AsyncMock(return_value=0)),
            patch.object(views, "read_resources", return_value=resources),
            patch.object(sources, "service_state", AsyncMock(return_value="active")),
        ]
        for item in self.patches:
            item.start()
        app = server.build_app(
            _settings(snapshot), set_buttons=False, record_disk=False
        )
        self.client = TestClient(TestServer(app))
        await self.client.start_server()

    async def asyncTearDown(self) -> None:
        for item in self.patches:
            item.stop()
        await self.client.close()

    async def test_requires_signature(self) -> None:
        self.assertEqual((await self.client.get("/api/launcher")).status, 401)

    async def test_reports_services_resources_and_problems(self) -> None:
        response = await self.client.get("/api/launcher", headers=_auth())
        body = await response.json()
        self.assertEqual(response.status, 200)
        self.assertEqual(
            [s["unit"] for s in body["services"]],
            ["ai-coding-agent", "ai-pm-agent", "ai-ops-agent"],
        )
        self.assertEqual(body["resources"]["hostname"], "vps")
        self.assertEqual(
            body["problems"][0], {"severity": "error", "text": "ai-ops-agent is failed"}
        )
        self.assertEqual(
            body["agents"],
            [
                {
                    "name": "coding",
                    "label": "Coding agent",
                    "path": "coding",
                    "service": "active",
                    "problem": None,
                    "detail": "running feature/x · Polling CI",
                    "unit": "ai-coding-agent",
                    "restarts": 0,
                    "errors_last_hour": 0,
                    "load_state": "loaded",
                    "up_seconds": None,
                }
            ],
        )

    async def test_root_page_is_the_launcher(self) -> None:
        self.assertEqual((await self.client.get("/")).status, 200)
        self.assertEqual((await self.client.get("/ops")).status, 200)
        for asset in (
            "styles.css",
            "js/dom.js",
            "js/api.js",
            "js/router.js",
            "js/views/launcher.js",
        ):
            self.assertEqual((await self.client.get(f"/static/{asset}")).status, 200)

    async def test_ops_without_snapshot_appears_with_failed_service(self) -> None:
        from dataclasses import replace

        from ai_dashboard.views import launcher_view

        settings = self.client.server.app[server.SETTINGS]
        settings = replace(
            settings,
            bots=(*settings.bots, BotSource("ops", "222:OPS", "ai-ops-agent", "ops")),
        )
        overview = await launcher_view(settings)
        ops = next(agent for agent in overview["agents"] if agent["name"] == "ops")
        self.assertEqual(ops["label"], "Ops agent")
        self.assertEqual(ops["path"], "ops")
        self.assertEqual(ops["service"], "failed")
        self.assertEqual(ops["errors_last_hour"], 0)


class MenuTargetTests(unittest.IsolatedAsyncioTestCase):
    async def test_each_bot_opens_its_own_window(self) -> None:
        calls = []

        async def handler(request: web.Request) -> web.Response:
            calls.append(
                (request.match_info["token"], (await request.json())["menu_button"])
            )
            return web.json_response({"ok": True})

        fake_app = web.Application()
        fake_app.router.add_post("/bot{token}/setChatMenuButton", handler)
        fake = TestServer(fake_app)
        await fake.start_server()
        self.addAsyncCleanup(fake.close)

        settings = Settings(
            public_url="https://h:8443",
            host="127.0.0.1",
            port=8787,
            owner_id=OWNER,
            bots=(
                BotSource("coding", TOKEN, "ai-coding-agent", "coding", Path("/x")),
                BotSource("ops", "222:OPS", "ai-ops-agent", "ops"),
                BotSource("pm", "333:PM", "ai-pm-agent", "pm", Path("/y")),
            ),
        )
        await server._point_menu_buttons(settings, str(fake.make_url("")).rstrip("/"))
        urls = {token: button["web_app"]["url"] for token, button in calls}
        self.assertEqual(
            urls,
            {
                TOKEN: "https://h:8443/coding",
                "222:OPS": "https://h:8443/ops",
                "333:PM": "https://h:8443/pm",
            },
        )


class PmWindowTests(unittest.IsolatedAsyncioTestCase):
    async def test_pm_window_and_launcher_row(self) -> None:
        from ai_dashboard import views

        tmp = Path(tempfile.mkdtemp())
        coding_snapshot = tmp / "coding.json"
        coding_snapshot.write_text(
            json.dumps({"format": 1, "updated_at": time.time(), "queue": []})
        )
        pm_snapshot = tmp / "pm.json"
        pm_snapshot.write_text(
            json.dumps(
                {
                    "format": 1,
                    "updated_at": time.time(),
                    "active_project": "channel-cast",
                    "todos": {
                        "project": "channel-cast",
                        "open": ["release apk"],
                        "open_count": 1,
                        "done": 2,
                    },
                    "projects": [{"name": "channel-cast", "open": 1, "done": 2}],
                    "rules": [{"file": "global/kotlin.md", "count": 3}],
                }
            )
        )
        settings = Settings(
            public_url="https://h",
            host="127.0.0.1",
            port=8787,
            owner_id=OWNER,
            bots=(
                BotSource(
                    "coding", TOKEN, "ai-coding-agent", "coding", coding_snapshot
                ),
                BotSource("pm", "333:PM", "ai-pm-agent", "pm", pm_snapshot),
            ),
            monitored_services=("ai-pm-agent",),
            state_dir=tmp,
        )
        status = {
            "unit": "ai-pm-agent",
            "load_state": "loaded",
            "state": "active",
            "sub_state": "",
            "restarts": 0,
            "since": "",
        }
        with (
            patch.object(sources, "service_state", AsyncMock(return_value="active")),
            patch.object(
                views,
                "unit_status",
                AsyncMock(side_effect=lambda unit: {**status, "unit": unit}),
            ),
            patch.object(views, "recent_errors", AsyncMock(return_value=0)),
            patch.object(views, "read_resources", side_effect=OSError("no /proc here")),
        ):
            client = TestClient(
                TestServer(
                    server.build_app(settings, set_buttons=False, record_disk=False)
                )
            )
            await client.start_server()
            try:
                pm = await (await client.get("/api/pm", headers=_auth("333:PM"))).json()
                launcher = await (
                    await client.get("/api/launcher", headers=_auth())
                ).json()
            finally:
                await client.close()

        self.assertEqual(pm["opened_from"], "pm")
        self.assertEqual(pm["snapshot"]["todos"]["open"], ["release apk"])
        self.assertEqual(
            [(a["name"], a["detail"]) for a in launcher["agents"]],
            [("coding", "idle"), ("pm", "channel-cast · 1 open · 2 done")],
        )
        self.assertIsNone(launcher["resources"])  # unreadable /proc degrades, not fails


class DetailTests(unittest.TestCase):
    def test_coding_detail(self) -> None:
        from ai_dashboard.views import coding_detail

        self.assertEqual(coding_detail({"service": "failed"}), "service failed")
        idle = {
            "service": "active",
            "snapshot": {"queue": [1, 2], "project": {"name": "cc"}},
        }
        self.assertEqual(coding_detail(idle), "idle · 2 queued · cc")

    def test_pm_detail(self) -> None:
        from ai_dashboard.views import pm_detail

        self.assertEqual(
            pm_detail({"service": "active", "snapshot": None}), "no data yet"
        )
        no_project = {
            "service": "active",
            "snapshot": {"todos": None, "projects": [1, 2]},
        }
        self.assertEqual(pm_detail(no_project), "no active project · 2 projects")


class ImageStorageTests(unittest.TestCase):
    unknown = {"used_bytes": None, "cap_bytes": None, "updated_at": None}

    def _storage(self, snapshot: dict) -> dict:
        from ai_dashboard.views import image_storage

        bots = [BotSource("coding", TOKEN, "ai-coding-agent", "coding")]
        return image_storage(bots, [{"service": "active", "snapshot": snapshot}])

    def test_unknown_until_the_agent_publishes_a_usable_field(self) -> None:
        self.assertEqual(self._storage({"updated_at": 5}), self.unknown)
        bad_values = (
            "3 GB",
            {"used_bytes": "1", "cap_bytes": 9},
            {"used_bytes": -1, "cap_bytes": 9},
            {"used_bytes": 1, "cap_bytes": 0},
            {"used_bytes": True, "cap_bytes": 9},
            {"used_bytes": 1},
        )
        for images in bad_values:
            snapshot = {"updated_at": 5, "images": images}
            self.assertEqual(self._storage(snapshot), self.unknown, images)

    def test_no_coding_agent_is_unknown(self) -> None:
        from ai_dashboard.views import image_storage

        self.assertEqual(image_storage([], []), self.unknown)

    def test_known_figures_keep_the_snapshot_time(self) -> None:
        snapshot = {"updated_at": 5, "images": {"used_bytes": 3, "cap_bytes": 9}}
        self.assertEqual(
            self._storage(snapshot),
            {"used_bytes": 3, "cap_bytes": 9, "updated_at": 5},
        )


class ImageUploadTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.inbox = self.tmp / "inbox"
        self.uploads = self.tmp / "uploads"
        settings = Settings(
            public_url="https://1-2-3-4.sslip.io:8443",
            host="127.0.0.1",
            port=8787,
            owner_id=OWNER,
            bots=(
                BotSource(
                    "coding",
                    TOKEN,
                    "ai-coding-agent",
                    "coding",
                    self.tmp / "snapshot.json",
                    inbox_dir=self.inbox,
                ),
            ),
            state_dir=self.tmp,
        )
        app = server.build_app(settings, set_buttons=False, record_disk=False)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.service = patch.object(
            server, "service_state", AsyncMock(return_value="active")
        )
        self.service.start()

    async def asyncTearDown(self) -> None:
        self.service.stop()
        await self.client.close()

    def staged(self) -> list[str]:
        if not self.uploads.is_dir():
            return []
        return sorted(path.name for path in self.uploads.iterdir())

    async def image(
        self, name="image", content_type="image/png", data=b"\x89PNG", headers=None
    ):
        form = aiohttp.FormData()
        form.add_field(name, data, filename="shot.png", content_type=content_type)
        return await self.client.post(
            "/api/coding/images",
            data=form,
            headers=_auth() if headers is None else headers,
        )

    async def post_task(self, images: str):
        body = {
            "action": "create_task",
            "args": {"repo": "repo", "text": "x", "todo": "-", "images": images},
        }
        return await self.client.post(
            "/api/coding/actions", data=json.dumps(body), headers=_auth()
        )

    async def test_reopen_action_authentication_and_validation(self) -> None:
        body = {"action": "reopen_task", "args": {"task": "0a1b2c3d"}}
        for headers, status in (({}, 401), (_auth(user_id=1), 403)):
            response = await self.client.post(
                "/api/coding/actions", json=body, headers=headers
            )
            self.assertEqual(response.status, status)
        for args in (
            {},
            {"task": 1},
            {"task": "../bad"},
            {"task": "0a1b2c3d", "tool": "codex"},
        ):
            response = await self.client.post(
                "/api/coding/actions",
                json={"action": "reopen_task", "args": args},
                headers=_auth(),
            )
            self.assertEqual(response.status, 400)
        self.assertFalse(self.inbox.exists())
        response = await self.client.post(
            "/api/coding/actions", json=body, headers=_auth()
        )
        self.assertEqual(response.status, 202)
        answer = await response.json()
        saved = json.loads((self.inbox / f"{answer['id']}.json").read_text())
        self.assertEqual(saved["action"], body["action"])
        self.assertEqual(saved["args"], body["args"])
        self.assertEqual(saved["requested_by"], "coding")
        self.assertEqual(len(list(self.inbox.iterdir())), 1)

    async def test_requires_the_owner_before_reading_anything(self) -> None:
        self.assertEqual((await self.image(headers={})).status, 401)
        self.assertEqual((await self.image(headers=_auth(user_id=1))).status, 403)
        self.assertEqual(self.staged(), [])

    async def test_stages_one_image_under_an_id(self) -> None:
        response = await self.image()
        self.assertEqual(response.status, 201)
        upload_id = (await response.json())["id"]
        self.assertRegex(upload_id, r"^[0-9a-f]{16}$")
        self.assertEqual(self.staged(), [f"{upload_id}.png"])
        self.assertEqual((self.uploads / f"{upload_id}.png").read_bytes(), b"\x89PNG")

    async def test_refuses_other_types_fields_and_bodies(self) -> None:
        for kwargs in (
            {"content_type": "text/html"},
            {"content_type": "image/svg+xml"},
            {"name": "file"},
            {"data": b""},
        ):
            response = await self.image(**kwargs)
            self.assertIn(response.status, (400, 415), kwargs)
        not_multipart = await self.client.post(
            "/api/coding/images", json={"image": "x"}, headers=_auth()
        )
        self.assertEqual(not_multipart.status, 400)
        self.assertEqual(self.staged(), [])

    async def test_declared_size_over_the_limit_is_refused_before_reading(self) -> None:
        with patch.object(server, "MAX_UPLOAD_BYTES", 1000):
            response = await self.client.post(
                "/api/coding/images", data=b"x" * 2000, headers=_auth()
            )
        self.assertEqual(response.status, 413)
        self.assertEqual(self.staged(), [])

    async def test_streamed_size_over_the_limit_leaves_no_partial_file(self) -> None:
        with patch.object(server, "MAX_IMAGE_BYTES", 10_000):
            response = await self.image(data=b"x" * 20_000)
        self.assertEqual(response.status, 413)
        self.assertEqual(self.staged(), [])

    async def test_an_upload_that_never_finishes_is_answered_and_dropped(self) -> None:
        async def never_finishes(*_args) -> str:
            await asyncio.sleep(3600)
            return "unreachable"

        with (
            patch.object(server, "UPLOAD_TIMEOUT_SECONDS", 0.05),
            patch.object(server, "_receive_image", never_finishes),
        ):
            response = await self.image()
        self.assertEqual(response.status, 408)
        self.assertIn("longer than", (await response.json())["error"])

    async def test_a_task_takes_its_staged_images_into_the_inbox(self) -> None:
        first = (await (await self.image()).json())["id"]
        second_response = await self.image(content_type="image/jpeg", data=b"jpg")
        second = (await second_response.json())["id"]
        response = await self.post_task(f"{first},{second}")
        self.assertEqual(response.status, 202)
        request_id = (await response.json())["id"]
        saved = json.loads((self.inbox / f"{request_id}.json").read_text())
        self.assertEqual(
            saved["args"]["images"], [{"name": "1.png"}, {"name": "2.jpg"}]
        )
        folder = self.inbox / "uploads" / request_id
        self.assertEqual((folder / "1.png").read_bytes(), b"\x89PNG")
        self.assertEqual((folder / "2.jpg").read_bytes(), b"jpg")
        self.assertEqual(self.staged(), [])

    async def test_a_task_names_only_images_that_are_still_staged(self) -> None:
        response = await self.post_task("0123456789abcdef")
        self.assertEqual(response.status, 400)
        staged = (await (await self.image()).json())["id"]
        response = await self.post_task(f"{staged},{staged}")
        self.assertEqual(response.status, 400)
        self.assertEqual(self.staged(), [f"{staged}.png"])
        self.assertFalse(self.inbox.exists())

    async def test_two_tasks_cannot_both_take_the_same_staged_image(self) -> None:
        staged = (await (await self.image()).json())["id"]
        arrived = 0

        async def hold_until_both_checked(_service: str) -> str:
            # Each request waits here after its staged check, so both pass the
            # check before either one moves the image.
            nonlocal arrived
            arrived += 1
            while arrived < 2:
                await asyncio.sleep(0)
            return "active"

        with patch.object(server, "service_state", hold_until_both_checked):
            first, second = await asyncio.gather(
                self.post_task(staged), self.post_task(staged)
            )
        loser = first if first.status == 400 else second
        self.assertEqual(sorted([first.status, second.status]), [202, 400])
        self.assertIn("already used", (await loser.json())["error"])
        self.assertEqual(self.staged(), [])
        self.assertEqual(len(list(self.inbox.glob("*.json"))), 1)

    async def test_a_task_without_images_sends_no_images(self) -> None:
        response = await self.post_task("")
        self.assertEqual(response.status, 202)
        request_id = (await response.json())["id"]
        saved = json.loads((self.inbox / f"{request_id}.json").read_text())
        self.assertNotIn("images", saved["args"])
