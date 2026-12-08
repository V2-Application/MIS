"""Ask settings (08-Dec-2026): GET/PUT /prefs and the model typed questions use.

    venv\\Scripts\\python -m unittest tests.test_ask_prefs
"""
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# The deploy runner has no ml-engine/.env: app.api.env refuses to import without JWT_SECRET (deploy #55-57).
os.environ.setdefault("JWT_SECRET", "unit-test-only")
os.environ.setdefault("CC_ANTHROPIC_API_KEY", "unit-test-only")
os.environ.setdefault("CC_SDK_PRELOAD", "0")
os.environ["VOICE_TTS_PROVIDER"] = "sarvam"

from fastapi import FastAPI  # noqa: E402
from starlette.testclient import TestClient  # noqa: E402

from app.api import ceo_chat as cc  # noqa: E402
from app.api.voice import prefs  # noqa: E402

USER = {"username": "unit", "permissions": ["sfwg_mis_ceo:view"]}


class Store:
    rows: dict = {}

    @staticmethod
    async def load(user):
        prefs._cache[user] = dict(Store.rows.get(user, {}))
        return prefs._cache[user]

    @staticmethod
    async def save(user, key, value):
        prefs._cache.setdefault(user, {})[key] = value
        Store.rows.setdefault(user, {})[key] = value


class Prefs(unittest.TestCase):
    def setUp(self):
        self._saved = (prefs.load, prefs.save, os.environ.get("CC_CHAT_MODELS"), os.environ.get("CC_CHAT_MODEL"))
        prefs.load, prefs.save = Store.load, Store.save
        Store.rows = {}
        prefs._cache.clear()
        os.environ.pop("CC_CHAT_MODELS", None)
        os.environ["CC_CHAT_MODEL"] = "claude-opus-5-5"
        app = FastAPI()
        app.include_router(cc.router, prefix="/api/saleplan/ceo/chat")
        app.dependency_overrides[cc.view] = lambda: USER
        self.client = TestClient(app)

    def tearDown(self):
        prefs.load, prefs.save = self._saved[0], self._saved[1]
        for k, v in (("CC_CHAT_MODELS", self._saved[2]), ("CC_CHAT_MODEL", self._saved[3])):
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def get(self):
        r = self.client.get("/api/saleplan/ceo/chat/prefs")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def put(self, body):
        return self.client.put("/api/saleplan/ceo/chat/prefs", json=body)

    def test_defaults(self):
        p = self.get()
        self.assertEqual(p["model"], "claude-opus-5-5")
        self.assertEqual([m["id"] for m in p["models"]], ["claude-sonnet-5-5", "claude-opus-5-5"])
        self.assertEqual(p["voice"], "shubh")
        self.assertEqual(len(p["voices"]), 6)

    def test_pick_model_and_voice(self):
        r = self.put({"model": "claude-sonnet-5-5"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["model"], "claude-sonnet-5-5")
        self.assertEqual(self.put({"voice": "priya"}).json()["voice"], "priya")
        self.assertEqual(Store.rows["unit"], {"model": "claude-sonnet-5-5", "voice": "priya"})
        prefs._cache.clear()   # another device / after a restart
        p = self.get()
        self.assertEqual((p["model"], p["voice"]), ("claude-sonnet-5-5", "priya"))

    def test_unknown_values_refused(self):
        self.assertEqual(self.put({"model": "claude-fable-5-2"}).status_code, 400)
        self.assertEqual(self.put({"voice": "zzz"}).status_code, 400)
        self.assertEqual(self.put({"voice": 5}).status_code, 400)
        self.assertEqual(Store.rows, {})

    def test_admin_list_narrows_choice(self):
        Store.rows = {"unit": {"model": "claude-sonnet-5-5"}}
        os.environ["CC_CHAT_MODELS"] = "claude-opus-5-5"
        p = self.get()
        self.assertEqual([m["id"] for m in p["models"]], ["claude-opus-5-5"])
        self.assertEqual(p["model"], "claude-opus-5-5")   # a pick no longer allowed falls back to the default
        self.assertEqual(asyncio.run(cc.user_model("unit")), "claude-opus-5-5")

    def test_typed_question_uses_the_pick(self):
        Store.rows = {"unit": {"model": "claude-sonnet-5-5"}}
        self.assertEqual(asyncio.run(cc.user_model("unit")), "claude-sonnet-5-5")
        self.assertEqual(asyncio.run(cc.user_model("someone-else")), "claude-opus-5-5")


if __name__ == "__main__":
    unittest.main()
