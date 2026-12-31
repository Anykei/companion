"""Проверка одной личности без истории и базы данных.

Без параметров печатает системную инструкцию Ники. Для своего файла укажите
--persona profile.json. Только --list запрашивает список моделей. Пара --model
и --ask отправляет единственный текстовый запрос на локальный сервер LM Studio.
"""

import argparse
import http.client
import json
import os
import sys
from pathlib import Path


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "Проверьте параметры команды. Справка доступна по --help.\n")


def arguments(argv):
    parser = Arguments(
        usage=argparse.SUPPRESS, description=__doc__, add_help=False, allow_abbrev=False
    )
    group = parser.add_argument_group("Параметры")
    group.add_argument("-h", "--help", action="help", help="показать справку")
    group.add_argument("--list", action="store_true", help="вывести идентификаторы моделей")
    group.add_argument("--persona", default="nika", metavar="ID_ИЛИ_ФАЙЛ",
                       help="Ника по умолчанию (nika). Также rin, mira, yoruichi, blair или файл JSON")
    group.add_argument("--mode", default="chat", choices=("chat", "work", "game", "rpg", "defeat"),
                       help="ситуация для диалога")
    group.add_argument("--name", metavar="ИМЯ", help="имя героини")
    group.add_argument("--address", metavar="ОБРАЩЕНИЕ", help="как обращаться к пользователю")
    group.add_argument("--score", type=int, metavar="БАЛЛЫ", help="взаимность от 0 до 100")
    group.add_argument("--romance", action="store_true", default=None, help="разрешить лёгкий флирт при достаточной взаимности")
    group.add_argument("--model", metavar="ID", help="модель LM Studio для проверки")
    group.add_argument("--ask", metavar="ВОПРОС", help="один тестовый вопрос")
    return parser.parse_args(argv)


def system_text(args):
    from .persona_core import defaults, parse_persona, render

    presets = defaults()
    if args.persona in presets:
        persona = presets[args.persona]
    else:
        path = Path(args.persona)
        if not path.is_file() or path.stat().st_size>16_384:
            raise ValueError
        persona = parse_persona(path.read_text(encoding="utf-8-sig"))
    profile = {key: value for key in ("name", "address", "score", "romance")
               if (value := getattr(args, key)) is not None}
    return render(persona, mode=args.mode, profile=profile or None)


def local_request(port, token, body):
    # Прямое соединение с фиксированным адресом. Никаких прокси и переходов по Location.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=120)
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        if body is None:
            conn.request("GET", "/v1/models", headers=headers)
        else:
            headers["Content-Type"] = "application/json"
            conn.request("POST", "/v1/chat/completions",
                         body=json.dumps(body).encode("utf-8"), headers=headers)
        response = conn.getresponse()
        if response.status != 200:
            raise http.client.HTTPException()
        raw = response.read(1_048_577)
        if len(raw) > 1_048_576:
            raise ValueError
        data = json.loads(raw)
        if not isinstance(data, dict) or "error" in data:
            raise ValueError
        if body is None:
            if not isinstance(data["data"], list):
                raise ValueError
            result = [item["id"] for item in data["data"]]
        else:
            result = [data["choices"][0]["message"]["content"]]
        if any(not isinstance(s, str) or not s.strip() or (token and token in s) for s in result):
            raise ValueError
        return "\n".join(result) or "В списке LM Studio нет моделей."
    finally:
        conn.close()


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    args = arguments(argv)
    if args.list and len(argv) != 1:
        print("Используйте --list отдельно от других параметров.", file=sys.stderr)
        return 2
    body = None
    if not args.list:
        if args.score is not None and not 0 <= args.score <= 100:
            print("Взаимность должна быть от 0 до 100.", file=sys.stderr)
            return 2
        if (args.model is not None or args.ask is not None) and not (
            (args.model or "").strip() and (args.ask or "").strip()
        ):
            print("Укажите вместе --model и --ask с непустыми значениями.", file=sys.stderr)
            return 2
        try:
            system = system_text(args)
        except ImportError:
            print("Поместите рядом модуль persona_core.py и его зависимости.", file=sys.stderr)
            return 2
        except (OSError, ValueError, RecursionError):
            print("Проверьте идентификатор, файл JSON и параметры профиля.", file=sys.stderr)
            return 2
        if args.model is None:
            print(system)
            return 0
        body = {"model": args.model, "stream": False, "max_tokens": 384, "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": args.ask},
        ]}
    try:
        port = int(os.getenv("LOCAL_LLM_PORT", "1234"))
        if not 1 <= port <= 65535:
            raise ValueError
    except ValueError:
        print("Задайте LOCAL_LLM_PORT в диапазоне от 1 до 65535.", file=sys.stderr)
        return 2
    try:
        print(local_request(port, os.getenv("LM_API_TOKEN"), body))
    except (OSError, ValueError, TypeError, KeyError, IndexError, RecursionError,
            http.client.HTTPException):
        print("Проверьте локальный сервер LM Studio, доступ, модель и формат ответа.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
