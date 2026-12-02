"""Nasdaq 官方财报日历抓取。

为什么不用 AFTERNS 了：它挂在 Cloudflare 后面，GitHub Actions 的机房 IP 几乎
每次都被判成爬虫返回 429 —— 实测 28 分钟只推进 80 只，311 只要跑几个小时。

Nasdaq 的日历接口一次请求就返回当天**全部**公司的财报安排，90 天窗口只要 90 个
请求，几分钟跑完，且没有 bot 墙。代价是丢掉了 AFTERNS 的「财报后股价反应」字段，
而那个我们本来就没用到。

接口形如：
    GET https://api.nasdaq.com/api/calendar/earnings?date=2026-12-02
    { data: { asOf, headers, rows: [{ symbol, name, time, epsForecast, ... }] } }

**窗口限制**：它只发布「已确认」的日期，实测 45~60 天之外全是
「No record found」。这与 AFTERNS 的「预估日期」互补 —— 远期的估算靠
历史快照保留，等它们进入窗口后由这里校正。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path

from scraper.afterns import (
    _fetch_html,
    load_events_doc,
    load_universe,
    load_zh_names,
    merge_events,
    next_generated_at,
    resolve_proxy,
    save_universe,
)

API_URL = "https://api.nasdaq.com/api/calendar/earnings?date={date}"

_REPO_ROOT = Path(__file__).resolve().parent.parent
_DEFAULT_OUT = _REPO_ROOT / "data" / "events.json"

# 站点只给「盘前/盘后/未定」三档，与项目里的枚举对应
_SESSION_MAP = {
    "time-pre-market": "pre-market",
    "time-after-hours": "post-market",
}


def parse_money(text) -> float | None:
    """把 "$2.41" / "$-0.12" / "$1,234.5" 转成 float。

    站点在没预期值时给空串或 "-"，不能当成 0 —— 那会让「是否超预期」全判错。
    """
    if text is None:
        return None
    cleaned = re.sub(r"[,$\s]", "", str(text)).strip()
    if not cleaned or cleaned in {"-", "--", "N/A", "n/a"}:
        return None
    try:
        return float(cleaned)
    except ValueError:
        return None


def session_from(time_field) -> str:
    """Nasdaq 的 time 字段 → 项目里的时段枚举。"""
    return _SESSION_MAP.get(str(time_field or "").strip(), "unknown")


def parse_day(payload: dict, report_date: str) -> list[dict]:
    """把一天的响应解析成「原始行」列表（还没套股票池）。"""
    rows = ((payload or {}).get("data") or {}).get("rows") or []
    parsed = []
    for row in rows:
        ticker = str(row.get("symbol") or "").strip().upper()
        if not ticker:
            continue
        parsed.append(
            {
                "ticker": ticker,
                "nameEn": row.get("name"),
                "reportDate": report_date,
                "session": session_from(row.get("time")),
                "epsEstimate": parse_money(row.get("epsForecast")),
            }
        )
    return parsed


def build_records(
    days: list[tuple[str, list[dict]]],
    universe: list[dict],
    zh_names: dict[str, str],
    fetched_at: str | None = None,
) -> list[dict]:
    """多天的原始行 → 项目记录。只保留股票池里的，同一只取最近的一次。"""
    sectors = {str(item["ticker"]).upper(): item.get("sector") for item in universe}
    names = {str(item["ticker"]).upper(): item.get("nameEn") for item in universe}
    only_watchlist = bool(sectors)

    by_ticker: dict[str, dict] = {}
    for report_date, rows in days:
        for row in rows:
            ticker = row["ticker"]
            if only_watchlist and ticker not in sectors:
                continue
            if ticker in by_ticker:
                continue  # 按日期升序遍历，先到的就是最近一次
            by_ticker[ticker] = {
                "ticker": ticker,
                "nameZh": zh_names.get(ticker),
                "nameEn": row.get("nameEn") or names.get(ticker),
                "sector": sectors.get(ticker),
                "reportDate": report_date,
                "session": row.get("session", "unknown"),
                "reportTime": None,
                "fiscalPeriod": None,
                "epsEstimate": row.get("epsEstimate"),
                "epsActual": None,
                "source": "nasdaq",
                "fetchedAt": fetched_at or date.today().isoformat(),
            }

    return sorted(by_ticker.values(), key=lambda item: (item["reportDate"], item["ticker"]))


def date_range(start: date, days: int) -> list[str]:
    """从 start 起连续 days 天的日期字符串（含 start）。"""
    return [(start + timedelta(days=offset)).isoformat() for offset in range(max(days, 0))]


def fetch_day(
    day: str,
    *,
    cache_dir: Path | str | None = None,
    proxy: str | None = None,
    timeout: int = 20,
) -> dict:
    cache_path = Path(cache_dir) / f"{day}.json" if cache_dir else None
    text = _fetch_html(
        API_URL.format(date=day),
        cache_path=cache_path,
        cache_hours=12,
        timeout=timeout,
        proxy=proxy,
    )
    return json.loads(text)


def collect(
    *,
    days: int = 60,
    start: date | None = None,
    universe: list[dict] | None = None,
    zh_names: dict[str, str] | None = None,
    cache_dir: Path | str | None = None,
    proxy: str | None = None,
    timeout: int = 20,
    delay: float = 1.0,
    on_progress=None,
) -> tuple[list[dict], list[str]]:
    """按天抓取并汇总。单天失败只记录警告，不影响整体。"""
    start = start or date.today()
    calendar = date_range(start, days)
    buckets: list[tuple[str, list[dict]]] = []
    warnings: list[str] = []

    for index, day in enumerate(calendar):
        if index and delay:
            time.sleep(delay)
        try:
            payload = fetch_day(
                day, cache_dir=cache_dir, proxy=proxy, timeout=timeout
            )
        except Exception as error:
            warnings.append(f"{day}：{error}")
        else:
            buckets.append((day, parse_day(payload, day)))

        if on_progress and (index + 1) % 10 == 0:
            on_progress(index + 1, len(calendar), day)

    return build_records(buckets, universe or [], zh_names or {}), warnings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="从 Nasdaq 日历抓取财报安排")
    parser.add_argument("--days", type=int, default=60, help="向后抓多少天（超过 60 天基本无数据）")
    parser.add_argument("--out", default=str(_DEFAULT_OUT), help="事件输出路径")
    parser.add_argument("--universe", default="data/universe.json", help="股票池")
    parser.add_argument("--cache-dir", default=".cache/nasdaq", help="按天响应的缓存目录")
    parser.add_argument("--zh", default=None, help="ticker→中文名 JSON")
    parser.add_argument("--delay", type=float, default=1.0, help="每天请求间隔秒数")
    parser.add_argument("--timeout", type=int, default=20, help="单次请求超时秒数")
    parser.add_argument("--proxy", default=None, help="代理地址，缺省读环境变量")
    args = parser.parse_args(argv)

    proxy = resolve_proxy(args.proxy)
    if proxy:
        print(f"使用代理：{proxy}")

    universe = load_universe(args.universe)
    if universe:
        print(f"股票池 {len(universe)} 只，只保留池内的公司")
    else:
        print("没有股票池，将收录全部公司（日历会很拥挤）", file=sys.stderr)

    existing_doc = load_events_doc(args.out)
    existing = list(existing_doc.get("events") or [])

    def progress(done: int, total: int, day: str) -> None:
        print(f"  进度 {done}/{total}（{day}）", flush=True)

    events, warnings = collect(
        days=args.days,
        universe=universe,
        zh_names=load_zh_names(args.zh),
        cache_dir=args.cache_dir,
        proxy=proxy,
        timeout=args.timeout,
        delay=args.delay,
        on_progress=progress,
    )

    for message in warnings:
        print(f"跳过：{message}", file=sys.stderr)

    if not events:
        print("没有抓到任何事件，未写入文件", file=sys.stderr)
        return 1

    merged = merge_events(existing, events)
    payload = {
        "generatedAt": next_generated_at(
            merged, existing, existing_doc.get("generatedAt")
        ),
        "events": merged,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"本轮抓到 {len(events)} 条，累计 {len(merged)} 条 → {out_path}")
    if warnings:
        print(f"跳过 {len(warnings)} 天")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
