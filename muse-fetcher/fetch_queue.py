#!/usr/bin/env python3
"""从 Cloudflare Worker 取回排队的 Telegram 消息，写进 Muse 的 inbox。

用法（在 Muse 的电脑上跑，Zhang 不用自己跑）：
    export WORKER_URL="https://telegram-webhook-queue.<你的子域名>.workers.dev"
    export PULL_SECRET="<PULL_SECRET>"
    python3 fetch_queue.py            # 取一次，写进 inbox，确认后 Worker 才删掉
    python3 fetch_queue.py --status   # 不取消息，只看队列里还有几条

每跑一次：
  1. GET <WORKER_URL>/pull，口令放 Authorization: Bearer 请求头里
  2. 每条 update 写成 ~/workspace/telegram/inbox/<update_id>.json
     （inbox、processed 或 sent 里已有的不会重复写、不会重复回）
  3. state/offset.json 更新成最大的 update_id + 1
  4. POST <WORKER_URL>/ack 确认这批，Worker 才真正删掉；
     确认失败也不怕，5 分钟后消息会自动重新投递
  5. 打印取到了几条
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
PROCESSED = INBOX / "processed"
SENT = BASE / "sent"
STATE = BASE / "state"


def save_json(path: Path, data: dict) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def request(worker_url: str, pull_secret: str, path: str, data: bytes | None = None):
    req = urllib.request.Request(
        f"{worker_url}{path}",
        data=data,
        method="POST" if data is not None else None,
        headers={
            "User-Agent": "Muse-Telegram-Fetcher/1.0",
            "Authorization": f"Bearer {pull_secret}",
        },
    )
    if data is not None:
        req.add_header("Content-Type", "application/json")
    return req


def already_handled(uid: int) -> bool:
    return (
        (INBOX / f"{uid}.json").exists()
        or (PROCESSED / f"{uid}.json").exists()
        or (SENT / f"{uid}.json").exists()
    )


def main(argv: list[str]) -> int:
    worker_url = os.environ.get("WORKER_URL", "").rstrip("/")
    pull_secret = os.environ.get("PULL_SECRET", "")
    if not worker_url or not pull_secret:
        print("请先设置 WORKER_URL 和 PULL_SECRET 两个环境变量", file=sys.stderr)
        return 2

    if "--status" in argv:
        try:
            with urllib.request.urlopen(
                request(worker_url, pull_secret, "/status"), timeout=30
            ) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # noqa: BLE001 - 报错就退出，下次再取
            print(f"查状态失败：{exc}", file=sys.stderr)
            return 1
        pending = payload.get("pending", 0)
        if not pending:
            print("队列是空的，没有待取的消息。")
        else:
            print(
                f"待取 {pending} 条，最老的 update_id 是 "
                f"{payload.get('oldest_update_id')}，已经等了 "
                f"{payload.get('oldest_wait_seconds', 0)} 秒。"
            )
        return 0

    try:
        with urllib.request.urlopen(
            request(worker_url, pull_secret, "/pull"), timeout=30
        ) as resp:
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
    written_ids = []
    for upd in updates:
        uid = upd.get("update_id")
        if uid is None:
            continue
        max_id = uid if max_id is None else max(max_id, uid)
        if already_handled(uid):
            written_ids.append(uid)
            continue
        save_json(INBOX / f"{uid}.json", upd)
        written_ids.append(uid)

    if max_id is not None:
        save_json(STATE / "offset.json", {"offset": max_id + 1})

    print(f"取到 {len(updates)} 条消息，已写进 inbox，最新 update_id 是 {max_id}。")
    if written_ids:
        try:
            body = json.dumps({"update_ids": written_ids}).encode("utf-8")
            with urllib.request.urlopen(
                request(worker_url, pull_secret, "/ack", data=body), timeout=30
            ) as resp:
                acked = json.loads(resp.read().decode("utf-8"))
            print(f"已确认 {acked.get('acked', 0)} 条，Worker 那边删掉了。")
        except Exception as exc:  # noqa: BLE001 - 确认失败不致命，5 分钟后会重投
            print(f"确认失败（消息 5 分钟后会重新投递，不会丢）：{exc}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
