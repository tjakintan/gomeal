"""
Chat with a running ChefNex server from the terminal, over the same socket as the app.

    docker exec -it chefnex python chat_cli.py "<profile name>"

It signs in as that user with JWT_ACCESS_SECRET, so use your own account: messages, recipes and
facts are saved to it, and count towards its daily limit.

Commands:  /photo <file or https URL> [question]   /post <id>   (the post "this" means)
           /new   /history   /open <number>   /quit
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

import load_config  # noqa: F401  Must be first: loads the selected environment.

import jwt
import socketio

from services.db import query

QUIET = {"chat_started", "chat_token", "chat_done", "chat_error"}


def sign_in(name: str) -> tuple[str, str]:
    rows = query("SELECT sub, profile_name FROM users WHERE status = 'active' "
                 "AND strpos(lower(profile_name), lower(%s)) > 0 "
                 "ORDER BY lower(profile_name) <> lower(%s) LIMIT 6", (name, name))
    exact = [r for r in rows if r["profile_name"].lower() == name.lower()]
    rows = exact if len(exact) == 1 else rows
    if len(rows) != 1:
        sys.exit(f"{len(rows)} users match {name!r}: {[r['profile_name'] for r in rows]}")
    token = jwt.encode({"sub": rows[0]["sub"], "exp": int(time.time()) + 8 * 3600},
                       os.environ["JWT_ACCESS_SECRET"], algorithm="HS256")
    return rows[0]["profile_name"], token


class Chat:
    def __init__(self, client: socketio.SimpleClient, full: bool) -> None:
        self.client, self.full = client, full
        self.conversation = self.post = None
        self.listed: list[dict] = []

    def card(self, event: str, data: dict) -> None:
        text = json.dumps(data, ensure_ascii=False, indent=2 if self.full else None)
        print(f"\n  [{event}] {text if self.full or len(text) < 300 else text[:300] + '...'}")

    def send(self, text: str, **media) -> None:
        message = {"text": text, "conversation_id": self.conversation, "post_id": self.post, **media}
        answer = self.client.call("chat_message", {k: v for k, v in message.items() if v is not None})
        if "error" in answer:
            print(f"[{answer['error']}]")
            return
        start = time.time()
        print("ChefNex: ", end="", flush=True)
        while True:
            event, data = self.client.receive(timeout=180)
            if event == "chat_token":
                print(data["text"], end="", flush=True)
            elif event == "chat_started":
                self.conversation = data["conversation_id"]
            elif event == "chat_memory":
                self.card(event, data)
                keep = input("  Remember this? [y/n] ").strip().lower().startswith("y")
                self.client.call("chat_memory_answer", {"id": data["id"], "keep": keep})
            elif event == "chat_error":
                print(f"[{data['error']}]")
                return
            elif event == "chat_done":
                print(f"\n  ({time.time() - start:.1f}s)")
                return
            elif event.startswith("chat_") and event not in QUIET:
                self.card(event, data)

    def command(self, line: str) -> None:
        name, _, rest = line.partition(" ")
        rest = rest.strip()
        if name == "/new":
            self.conversation = self.post = None
            print("New conversation.")
        elif name == "/post" and rest.isdigit():
            self.post = int(rest)
            print(f"\"This\" now means post {rest}.")
        elif name == "/photo" and rest:
            source, _, text = rest.partition(" ")
            if source.startswith("https://"):
                self.send(text, media_url=source)
            elif Path(source).is_file():
                self.send(text, media=Path(source).read_bytes())
            else:
                print(f"No file {source}. Inside Docker, only files in the container can be read.")
        elif name == "/history":
            self.listed = self.client.call("chat_history", {})["conversations"]
            for number, row in enumerate(self.listed, 1):
                print(f"  {number}. {row['title'] or '(no title)'}  {row['updated_at'][:16]}")
        elif name == "/open" and rest.isdigit() and 0 < int(rest) <= len(self.listed):
            self.conversation = self.listed[int(rest) - 1]["id"]
            for row in self.client.call("chat_open", {"conversation_id": self.conversation})["messages"]:
                print(f"{'You' if row['role'] == 'user' else 'ChefNex'}: {row['content']}")
                for card in row["cards"]:
                    self.card(card["event"], card["data"])
        else:
            print(__doc__.partition("Commands:")[2])


def main() -> None:
    parser = argparse.ArgumentParser(description="Chat with ChefNex in the terminal.")
    parser.add_argument("user", help="profile name to chat as, or part of it")
    parser.add_argument("--server", default="http://localhost:6970")
    parser.add_argument("--full", action="store_true", help="print whole cards, as the app gets them")
    args = parser.parse_args()
    name, token = sign_in(args.user)
    with socketio.SimpleClient() as client:
        try:
            client.connect(args.server, auth={"token": token})
        except socketio.exceptions.ConnectionError as exc:
            sys.exit(f"Could not connect to {args.server}: {exc}")
        print(f"Chatting as {name}. /help lists the commands, /quit leaves.")
        chat = Chat(client, args.full)
        while True:
            try:
                line = input("\nYou: ").strip()
                if line == "/quit":
                    return
                if line:
                    chat.command(line) if line.startswith("/") else chat.send(line)
            except (EOFError, KeyboardInterrupt):
                return
            except socketio.exceptions.TimeoutError:
                print("[no answer]")


if __name__ == "__main__":
    main()
