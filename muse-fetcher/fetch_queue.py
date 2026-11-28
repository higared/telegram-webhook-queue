#!/usr/bin/env python3
"""从 Cloudflare Worker 取回排队的 Telegram 消息，写进 Muse 的 inbox。

用法（在 Muse 的电脑上跑，Zhang 不用自己跑）：
    export WORKER_URL="https://telegram-webhook-queue.<你的子域名>.workers.dev"
    export PULL_SECRET="<PULL_SECRET>"
    python3 fetch_queue.py

每跑一次：
  1. GET <WORKER_URL>/pull?secret=<PULL_SECRET>
  2. 每条 update 写成 ~/workspace/telegram/inbox/<update_id>.json
  3. state/offset.json 更新成最大的 update_id + 1
  4. 打印取到了几条
取到空列表就什么都不做。口令不对会报错退出，不会清空队列。
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

BASE = Path.home() / "workspace" / "telegram"
INBOX = BASE / "inbox"
STATE = BASE / "state"


def save_json(path: Path, data: dict) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def main() -> int:
    worker_url = os.environ.get("WORKER_URL", "").rstrip("/")
    pull_secret = os.environ.get("PULL_SECRET", "")
    if not worker_url or not pull_secret:
        print("请先设置 WORKER_URL 和 PULL_SECRET 两个环境变量", file=sys.stderr)
        return 2

    url = f"{worker_url}/pull?secret={pull_secret}"
    req = urllib.request.Request(url, headers={"User-Agent": "Muse-Telegram-Fetcher/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:  # noqa: BLE001 - 报错就退出，下次再取
        print(f"取消息失败：{exc}", file=sys.stderr)
        return 1

    updates = payload.get("updates") or []
    if not updates:
        print("队列是空的，没有新消息。")
        return 0

    INBOX.mkdir(parents=True, exist_ok=True)
    STATE.mkdir(parents=True, exist_ok=True)
    max_id = None
    for upd in updates:
        uid = upd.get("update_id")
        if uid is None:
            continue
        max_id = uid if max_id is None else max(max_id, uid)
        target = INBOX / f"{uid}.json"
        if not target.exists():
            save_json(target, upd)

    if max_id is not None:
        save_json(STATE / "offset.json", {"offset": max_id + 1})

    print(f"取到 {len(updates)} 条消息，已写进 inbox，最新 update_id 是 {max_id}。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
