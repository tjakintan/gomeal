"""
Ask a running ChefNex server for a recipe and print the JSON.

    python generate_cli.py "chicken alfredo"
    python generate_cli.py "chicken alfredo" --field steps
    python generate_cli.py --media https://<allowed host>/video.mp4

Inside Docker: docker compose exec chefnex python generate_cli.py "chicken alfredo"
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from typing import get_args

import load_config  # noqa: F401  (loads CHEFNEX_API_KEY)
from schemas import GenerateField


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate a recipe with ChefNex.")
    parser.add_argument("name", nargs="?", help="dish name")
    parser.add_argument("--media", help="image or video URL")
    parser.add_argument("--field", default="all", choices=get_args(GenerateField))
    parser.add_argument("--server", default="http://localhost:6970")
    args = parser.parse_args()
    if not args.name and not args.media:
        parser.error("give a dish name, --media, or both")

    request = urllib.request.Request(
        f"{args.server}/generate",
        data=json.dumps({"n": args.name, "m": args.media, "q": args.field}).encode(),
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {os.environ.get('CHEFNEX_API_KEY', '')}"})
    try:
        with urllib.request.urlopen(request, timeout=600) as resp:
            print(json.dumps(json.load(resp), indent=2, ensure_ascii=False))
    except urllib.error.HTTPError as exc:
        sys.exit(f"HTTP {exc.code}: {exc.read().decode()}")
    except urllib.error.URLError as exc:
        sys.exit(f"Could not reach {args.server}: {exc.reason}")


if __name__ == "__main__":
    main()
