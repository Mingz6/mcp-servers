"""Run: python -m unittest test_mcp_server -v

Telethon is replaced by a fake before mcp_server is imported, so only `mcp` has to be installed and nothing
talks to Telegram. The fake client records what the tools asked of it.
"""

import asyncio
import importlib
import json
import os
import sys
import tempfile
import types
import unittest
from unittest import mock


def _install_fake_telethon() -> None:
    root = types.ModuleType("telethon")
    tl = types.ModuleType("telethon.tl")
    tl_types = types.ModuleType("telethon.tl.types")
    functions = types.ModuleType("telethon.tl.functions")
    contacts = types.ModuleType("telethon.tl.functions.contacts")

    class User:
        def __init__(self, id, first_name="", last_name="", username=None, phone=None):
            self.id, self.first_name, self.last_name = id, first_name, last_name
            self.username, self.phone = username, phone

    class Chat:
        def __init__(self, id, title=""):
            self.id, self.title = id, title

    class Channel(Chat):
        def __init__(self, id, title="", broadcast=False):
            super().__init__(id, title)
            self.broadcast = broadcast

    class Message:
        pass

    class GetContactsRequest:
        def __init__(self, hash):
            self.hash = hash

    class TelegramClient:
        def __init__(self, *args, **kwargs):
            raise AssertionError("a test must patch mcp_server.TelegramClient")

    tl_types.User, tl_types.Chat, tl_types.Channel, tl_types.Message = User, Chat, Channel, Message
    contacts.GetContactsRequest = GetContactsRequest
    root.TelegramClient = TelegramClient
    root.tl, tl.types, tl.functions, functions.contacts = tl, tl_types, functions, contacts
    sys.modules.update({
        "telethon": root,
        "telethon.tl": tl,
        "telethon.tl.types": tl_types,
        "telethon.tl.functions": functions,
        "telethon.tl.functions.contacts": contacts,
    })


_install_fake_telethon()
os.environ["TELEGRAM_API_ID"] = "12345"
os.environ["TELEGRAM_API_HASH"] = "0123456789abcdef"

import mcp_server  # noqa: E402
from telethon.tl.types import Chat, User  # noqa: E402  (the fakes above)


class Dialog:
    def __init__(self, id, name):
        self.id, self.name = id, name
        self.entity = Chat(id, name)


class FakeClient:
    """Stands in for TelegramClient: one per construction, recorded on the factory."""

    def __init__(self, factory, session, api_id, api_hash):
        self.factory, self.api_id, self.api_hash = factory, api_id, api_hash
        self.connected = False
        self.sent, self.searched = [], []

    async def connect(self):
        await asyncio.sleep(0)  # a real connect yields to the loop; a second caller can run here
        self.connected = True

    def is_connected(self):
        return self.connected

    async def is_user_authorized(self):
        return self.factory.authorized

    async def disconnect(self):
        self.connected = False

    async def iter_dialogs(self, limit=None):
        for dialog in self.factory.dialogs[:limit]:
            yield dialog

    async def get_entity(self, identifier):
        return ("by-id", identifier)

    async def iter_messages(self, entity, limit=None, offset_id=0, search=None):
        self.searched.append(entity)
        return
        yield

    async def send_message(self, entity, text, **kwargs):
        self.sent.append((entity, text))
        return types.SimpleNamespace(id=99, date=None)

    async def __call__(self, request):
        return types.SimpleNamespace(users=self.factory.contacts)


class Factory:
    def __init__(self, dialogs=(), contacts=(), authorized=True):
        self.dialogs, self.contacts, self.authorized = list(dialogs), list(contacts), authorized
        self.made = []

    def __call__(self, session, api_id, api_hash):
        client = FakeClient(self, session, api_id, api_hash)
        self.made.append(client)
        return client


def run(coro):
    return asyncio.run(coro)


class Base(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        session_dir = os.path.join(home.name, ".telegram-mcp")
        for name, value in (("SESSION_DIR", session_dir), ("SESSION_FILE", os.path.join(session_dir, "session"))):
            patcher = mock.patch.object(mcp_server, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        mcp_server._client = None
        # Each test runs in its own event loop; a lock that waited in another loop can't be reused.
        if hasattr(mcp_server, "_client_lock"):
            mcp_server._client_lock = asyncio.Lock()

    def use(self, factory):
        patcher = mock.patch.object(mcp_server, "TelegramClient", factory)
        patcher.start()
        self.addCleanup(patcher.stop)
        return factory


class ChatNameTest(Base):
    def test_empty_chat_sends_nothing(self):
        factory = self.use(Factory([Dialog(1, "Boss"), Dialog(2, "Lily")]))
        for chat in ("", "   "):
            with self.assertRaises(ValueError, msg=repr(chat)):
                run(mcp_server.telegram_send_message(chat=chat, text="hi"))
        self.assertEqual([c.sent for c in factory.made if c.sent], [])

    def test_blank_chat_searches_everywhere(self):
        factory = self.use(Factory([Dialog(1, "Boss")]))
        run(mcp_server.telegram_search(query="invoice", chat="   "))
        self.assertEqual(factory.made[-1].searched, [None])

    def test_exact_name_wins_over_a_newer_partial_match(self):
        factory = self.use(Factory([Dialog(1, "Lily Chen family"), Dialog(2, "Lily")]))
        run(mcp_server.telegram_send_message(chat="lily", text="See you at 5."))
        self.assertEqual([(e.id, t) for e, t in factory.made[-1].sent], [(2, "See you at 5.")])

    def test_partial_name_matching_two_chats_is_refused(self):
        factory = self.use(Factory([Dialog(1, "Lily Chen family"), Dialog(2, "Lily Wong")]))
        with self.assertRaises(ValueError) as caught:
            run(mcp_server.telegram_send_message(chat="Lily", text="hi"))
        self.assertIn("Lily Chen family (id 1)", str(caught.exception))
        self.assertIn("Lily Wong (id 2)", str(caught.exception))
        self.assertEqual(factory.made[-1].sent, [])

    def test_two_chats_with_the_same_name_are_refused(self):
        factory = self.use(Factory([Dialog(1, "Lily"), Dialog(2, "Lily")]))
        with self.assertRaises(ValueError):
            run(mcp_server.telegram_send_message(chat="Lily", text="hi"))
        self.assertEqual(factory.made[-1].sent, [])

    def test_one_partial_match_still_resolves(self):
        factory = self.use(Factory([Dialog(1, "Boss"), Dialog(2, "Lily Chen family")]))
        run(mcp_server.telegram_send_message(chat="chen", text="hi"))
        self.assertEqual([e.id for e, _ in factory.made[-1].sent], [2])

    def test_ids_usernames_and_phones_skip_the_name_search(self):
        factory = self.use(Factory([Dialog(1, "-100123 fans"), Dialog(2, "@lily fans")]))
        for chat, want in (("-100123", -100123), ("@lily", "@lily"), ("+16045550123", "+16045550123")):
            run(mcp_server.telegram_send_message(chat=chat, text="hi"))
            self.assertEqual(factory.made[-1].sent[-1][0], ("by-id", want))

    def test_non_ascii_digits_are_a_name_not_an_id(self):
        self.use(Factory([Dialog(1, "Boss")]))
        with self.assertRaisesRegex(ValueError, "Could not find chat: ²"):  # main: int("²") raised
            run(mcp_server.telegram_messages(chat="²"))

    def test_unknown_name_is_an_error(self):
        self.use(Factory([Dialog(1, "Boss")]))
        with self.assertRaisesRegex(ValueError, "Could not find chat: Nobody"):
            run(mcp_server.telegram_messages(chat="Nobody"))


class ClientLifecycleTest(Base):
    def test_concurrent_first_calls_share_one_client(self):
        factory = self.use(Factory())

        async def both():
            return await asyncio.gather(mcp_server._get_client(), mcp_server._get_client())

        first, second = run(both())
        self.assertIs(first, second)
        self.assertEqual(len(factory.made), 1)

    def test_a_failed_login_is_not_reused_by_the_next_call(self):
        factory = self.use(Factory(authorized=False))
        for _ in range(2):
            with self.assertRaisesRegex(RuntimeError, "Not logged in"):
                run(mcp_server._get_client())
        self.assertFalse(any(c.connected for c in factory.made))

    def test_close_then_call_reconnects(self):
        factory = self.use(Factory())
        run(mcp_server._get_client())
        run(mcp_server.telegram_close())
        run(mcp_server.telegram_close())
        run(mcp_server._get_client())
        self.assertEqual(len(factory.made), 2)
        self.assertFalse(factory.made[0].connected)


class LoginTest(Base):
    def test_2fa_password_is_hidden_and_kept_whole(self):
        class LoginClient(FakeClient):
            async def send_code_request(self, phone):
                self.factory.calls.append(("code", phone))

            async def sign_in(self, phone=None, code=None, password=None):
                if password is None:
                    raise RuntimeError("SessionPasswordNeededError")
                self.factory.calls.append(("password", password))

            async def get_me(self):
                return types.SimpleNamespace(first_name="Me", phone="16045550123")

        factory = Factory(authorized=False)
        factory.calls = []
        self.use(lambda *args: LoginClient(factory, *args))
        with mock.patch("builtins.input", side_effect=["+16045550123", "12345"]), \
                mock.patch("getpass.getpass", return_value=" two words ") as hidden, \
                mock.patch("sys.stdout"):
            run(mcp_server._interactive_login())
        hidden.assert_called_once()
        self.assertEqual(factory.calls, [("code", "+16045550123"), ("password", " two words ")])


class CredentialsTest(Base):
    def reload_with(self, **env):
        def restore():
            importlib.reload(mcp_server)

        self.addCleanup(restore)
        with mock.patch.dict(os.environ, env):
            importlib.reload(mcp_server)
        self.setUp()

    def test_blank_api_id_does_not_stop_the_server_starting(self):
        for value in ("", "${TELEGRAM_API_ID}", "my-app"):
            with self.subTest(value=value):
                self.reload_with(TELEGRAM_API_ID=value)  # HEAD: int() raised here, before the MCP handshake
                factory = self.use(Factory())
                with mock.patch.dict(os.environ, TELEGRAM_API_ID=value):
                    with self.assertRaisesRegex(RuntimeError, "TELEGRAM_API_ID"):
                        run(mcp_server._get_client())
                self.assertEqual(factory.made, [])

    def test_unexpanded_api_hash_is_not_sent_to_telegram(self):
        factory = self.use(Factory())
        with mock.patch.dict(os.environ, TELEGRAM_API_HASH="${TELEGRAM_API_HASH}"):
            importlib.reload(mcp_server)
            self.addCleanup(importlib.reload, mcp_server)
            self.setUp()
            self.use(factory)
            with self.assertRaisesRegex(RuntimeError, "TELEGRAM_API_HASH"):
                run(mcp_server._get_client())
        self.assertEqual(factory.made, [])


class ContactsTest(Base):
    def contacts(self, **kwargs):
        return json.loads(run(mcp_server.telegram_contacts(**kwargs)))

    def test_limit_zero_or_negative_returns_none(self):
        self.use(Factory(contacts=[User(i, f"Person {i}") for i in range(3)]))
        self.assertEqual(self.contacts(limit=0), [])
        self.assertEqual(self.contacts(limit=-1), [])
        self.assertEqual(len(self.contacts(limit=2)), 2)
        self.assertEqual(len(self.contacts(limit=500)), 3)

    def test_query_matches_name_or_username(self):
        self.use(Factory(contacts=[User(1, "Lily", username="lw"), User(2, "Boss", username="lily_b"), User(3, "Ann")]))
        self.assertEqual([c["id"] for c in self.contacts(query="LILY")], [1, 2])


if __name__ == "__main__":
    unittest.main()
