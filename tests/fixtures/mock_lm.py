"""Local LM Studio substitute for integration and manual acceptance tests."""

import argparse
import base64
import json
import select
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from queue import Queue

from PIL import Image

CONTROL_COLOR = (240, 32, 113)


class ModelServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port=0, *, token=None, report=False):
        super().__init__(("127.0.0.1", port), ModelHandler)
        self.token = token
        self.report = report
        self.generations = Queue()
        self.disconnections = Queue()

    def start(self):
        self.worker = threading.Thread(target=self.serve_forever, daemon=True)
        self.worker.start()
        return self

    def stop(self):
        self.shutdown()
        self.server_close()
        self.worker.join(5)


class ModelHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format, *_args):
        pass

    def fixed(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        if self.server.token and self.headers.get("Authorization") != f"Bearer {self.server.token}":
            self.fixed(401, {"error": "mock-private-error"})
            self.close_connection = True
            return False
        return True

    def do_GET(self):
        if self.authorized():
            if self.path == "/v1/models":
                self.fixed(200, {"data": [
                    {"id": "fixture-vision", "capabilities": {"vision": True}},
                    {"id": "fixture-text", "capabilities": {"vision": False}},
                    {"id": "fixture-unknown"},
                ]})
            else:
                self.fixed(404, {"error": "missing endpoint"})

    def do_POST(self):
        if not self.authorized():
            return
        if self.path != "/v1/chat/completions":
            self.fixed(404, {"error": "missing endpoint"})
            self.close_connection = True
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if not self.server.report:
            self.server.generations.put(payload)
        message = payload["messages"][-1]["content"]
        question = message if isinstance(message, str) else message[0]["text"]
        images = [] if isinstance(message, str) else [entry["image_url"]["url"] for entry in message[1:]]
        if self.server.report:
            print(json.dumps({"attachments": [describe_image(uri) for uri in images]}), flush=True)
        if images and payload["model"] == "fixture-text":
            self.fixed(400, {"error": "images are unsupported"})
            return
        if payload["model"] == "fixture-denied":
            self.fixed(401, {"error": "mock-private-error"})
            return
        if not payload.get("stream"):
            name = probe_color_names(images) if payload["model"] != "fixture-unknown-no-vision" else "UNKNOWN"
            self.fixed(200, {"choices": [{"message": {"content": name}}]})
            return
        if question == "[wait-before]":
            self.wait_for_disconnect(question)
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        if question == "Сравни защиту и вес для рабочего стола":
            self.chunk(self.delta("Защита выросла на 3 пункта, а вес — на 2 единицы. "))
            self.chunk(self.delta("Полный разбор остаётся в диалоге."))
            self.chunk(b"data: [DONE]\n\n")
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            return
        first = self.delta("Пример ответа. ")
        split = first.index("П".encode()) + 1
        self.chunk(first[:split])
        self.chunk(first[split:])
        if question == "[wait-middle]":
            self.wait_for_disconnect(question)
            return
        if question == "[drop]":
            self.close_connection = True
            return
        self.chunk(self.delta("Разница для открытых карточек — +3 к защите и +2 к весу."))
        self.chunk(b"data: [DONE]\n\n")
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()

    @staticmethod
    def delta(text):
        data = json.dumps({"choices": [{"delta": {"content": text}}]}, ensure_ascii=False)
        return f"data: {data}\n\n".encode()

    def chunk(self, value):
        self.wfile.write(f"{len(value):x}\r\n".encode() + value + b"\r\n")
        self.wfile.flush()

    def wait_for_disconnect(self, question):
        self.close_connection = True
        readable, _, _ = select.select([self.connection], [], [], 10)
        if readable:
            try:
                self.connection.settimeout(1)
                disconnected = not self.connection.recv(1, socket.MSG_PEEK)
            except ConnectionResetError:
                disconnected = True
            if disconnected:
                self.server.disconnections.put(question)


def describe_image(uri):
    with Image.open(BytesIO(base64.b64decode(uri.split(",", 1)[1]))) as image:
        rgb = image.convert("RGB")
        red, green, blue = CONTROL_COLOR
        frame = any(abs(r - red) < 12 and abs(g - green) < 12 and abs(b - blue) < 12
                    for r, g, b in rgb.get_flattened_data())
        return {"width": image.width, "height": image.height, "control_frame": frame}


def probe_color_names(images):
    if len(images) != 1:
        return "UNKNOWN"
    with Image.open(BytesIO(base64.b64decode(images[0].split(",", 1)[1]))) as image:
        rgb = image.convert("RGB")
        colors = []
        for x in (image.width // 4, image.width * 3 // 4):
            red, green, blue = rgb.getpixel((x, image.height // 2))
            leader = max(red, green, blue)
            if leader < 128 or leader == green or abs(red - blue) < 70:
                return "UNKNOWN"
            colors.append("red" if leader == red else "blue")
        return " ".join(colors)


if __name__ == "__main__":
    command = argparse.ArgumentParser(description=__doc__)
    command.add_argument("--port", type=int, default=1234)
    with ModelServer(command.parse_args().port, report=True) as server:
        print(f"Mock LM Studio at http://127.0.0.1:{server.server_port}/v1", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
