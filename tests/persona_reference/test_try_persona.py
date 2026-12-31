"""Проверки CLI. И сервер LM Studio, и ядро личностей имитируются в памяти."""

import io
import json
import os
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from persona import try_persona as cli


class PersonaCliTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"HTTP_PROXY": "http://invalid.local"}, clear=True))
        self.core = Mock()
        self.core.defaults.return_value = {key: {"id": key} for key in ("nika", "rin", "mira", "yoruichi", "blair")}
        self.core.render.return_value = "Системная инструкция"
        self.enterContext(patch.dict(sys.modules, {"persona.persona_core": self.core}))
        self.http = self.enterContext(patch.object(cli.http.client, "HTTPConnection"))
        self.conn = self.http.return_value
        self.resp = self.conn.getresponse.return_value
        self.resp.status = 200
        self.resp.read.return_value = json.dumps({"choices": [{"message": {"content": "Привет!"}}]}).encode()

    def invoke(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = cli.main(list(args))
        return code, out.getvalue(), err.getvalue()

    def test_preview_offline(self):
        os.environ["LOCAL_LLM_PORT"] = "некорректный"
        self.assertEqual(self.invoke(), (0, "Системная инструкция\n", ""))
        self.core.render.assert_called_once_with({"id": "nika"}, mode="chat", profile=None)
        self.http.assert_not_called()

    def test_profile_overrides(self):
        code, _, _ = self.invoke("--persona", "mira", "--mode", "defeat", "--name", "Мира",
                                 "--address", "Андрей", "--score", "0", "--romance")
        self.assertEqual(code, 0)
        self.core.render.assert_called_once_with({"id": "mira"}, mode="defeat",
            profile={"name": "Мира", "address": "Андрей", "score": 0, "romance": True})
        self.http.assert_not_called()

    def test_exported_profile(self):
        self.core.parse_persona.return_value = {"id": "custom"}
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as work:
            target=Path(work)/"Экспорт.json"
            target.write_text("{}", encoding="utf-8")
            self.assertEqual(self.invoke("--persona", str(target), "--score", "100")[0], 0)
            target.write_text("x"*16385, encoding="utf-8")
            self.assertEqual(self.invoke("--persona", str(target))[0], 2)
        self.core.parse_persona.assert_called_once_with("{}")
        self.core.render.assert_called_once_with({"id": "custom"}, mode="chat", profile={"score": 100})
        self.http.assert_not_called()

    def test_invalid_args_offline(self):
        for args in (("--ask", "тест"), ("--model", "a"), ("--model", " ", "--ask", "x"),
                     ("--score", "-1"), ("--score", "101"), ("--list", "--mode", "game")):
            with self.subTest(args=args):
                self.assertEqual(self.invoke(*args)[0], 2)
        self.core.render.side_effect = ValueError("приватные данные")
        code, out, err = self.invoke("--model", "a", "--ask", "вопрос")
        self.assertEqual(code, 2)
        self.assertNotIn("приватные данные", out+err)
        self.http.assert_not_called()

    def test_list_models(self):
        self.resp.read.return_value = b'{"data":[{"id":"a"},{"id":"b"}]}'
        self.assertEqual(self.invoke("--list"), (0, "a\nb\n", ""))
        self.http.assert_called_once_with("127.0.0.1", 1234, timeout=120)
        self.conn.request.assert_called_once_with("GET", "/v1/models", headers={"Accept":"application/json"})
        self.conn.close.assert_called_once()
        self.core.render.assert_not_called()

    def test_single_text_request(self):
        os.environ.update(LOCAL_LLM_PORT="4811", LM_API_TOKEN="privatekey")
        status, out, err = self.invoke("--model", "test", "--ask", "Вопрос")
        self.assertEqual((status, out, err), (0, "Привет!\n", ""))
        self.http.assert_called_once_with("127.0.0.1", 4811, timeout=120)
        self.conn.request.assert_called_once()
        call = self.conn.request.call_args
        self.assertEqual(call.args, ("POST", "/v1/chat/completions"))
        self.assertEqual(call.kwargs["headers"]["Authorization"], "Bearer privatekey")
        body = json.loads(call.kwargs["body"])
        self.assertEqual(body["model"], "test")
        self.assertFalse(body["stream"])
        self.assertEqual(body["messages"], [
            {"role": "system", "content": "Системная инструкция"},
            {"role": "user", "content": "Вопрос"},
        ])
        self.conn.close.assert_called_once()

    def test_no_redirect_or_error_disclosure(self):
        os.environ["LM_API_TOKEN"] = "privatekey"
        self.resp.read.return_value = b'{"error":"privatekey errorbody"}'
        for status in (301, 307, 401, 500, 200):
            self.resp.status = status
            self.conn.reset_mock()
            code, out, err = self.invoke("--model", "x", "--ask", "Вопрос")
            self.assertEqual(code, 1)
            self.assertEqual(out, "")
            self.assertNotIn("privatekey", err)
            self.assertNotIn("errorbody", err)
            self.conn.request.assert_called_once()
            self.conn.close.assert_called_once()
            if status != 200:
                self.resp.read.assert_not_called()

    def test_bad_port_or_closed_connection(self):
        os.environ["LOCAL_LLM_PORT"]="65536"
        self.assertEqual(self.invoke("--list")[0], 2)
        self.http.assert_not_called()
        os.environ["LOCAL_LLM_PORT"]="1234"
        self.conn.request.side_effect = ConnectionError("приватные данные")
        code, out, err = self.invoke("--list")
        self.assertEqual(code, 1)
        self.assertNotIn("приватные данные", out+err)
        self.conn.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
