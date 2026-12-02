"""AFTERNS 财报数据抓取与解析。

数据藏在 Next.js 的 RSC 载荷里（`self.__next_f.push([1,"..."])`）。页面的 DOM
全是 Tailwind 工具类（`text-[11px] text-muted` 之类），靠选择器抓极易随改版失效，
所以这里不解析 DOM，而是从载荷里取出结构化的 `stock` 对象 —— 字段名稳定。

对外只产出一件事：把某只股票的「下次财报」归一化成项目约定的记录格式，
交给 Node 侧生成 ICS。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE_URL = "https://afterns.com/en/stock/{ticker}"
STOCKS_URL = "https://afterns.com/en/stocks"

BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

# 页面里 RSC 载荷的写入形式：self.__next_f.push([1,"<JSON 字符串字面量>"])
_PUSH_PATTERN = re.compile(r'self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)', re.S)

_REPO_ROOT = Path(__file__).resolve().parent.parent
_DEFAULT_ZH = _REPO_ROOT / "scraper" / "data" / "company-zh.json"

# 站点的行业名是韩语（默认语言站），统一映射成中文再落库，
# 否则看板上会出现「임의소비재」这种用户看不懂的分类。
SECTOR_ZH = {
    "IT": "IT",
    "산업재": "工业",
    "임의소비재": "可选消费",
    "금융": "金融",
    "헬스케어": "医疗",
    "에너지": "能源",
    "필수소비재": "必需消费",
    "유틸리티": "公用事业",
    "커뮤니케이션": "通信",
    "소재": "材料",
    "부동산": "房地产",
    "기타": "其他",
}


def translate_sector(raw: str | None) -> str:
    """韩语/英语行业名 → 中文。未知值原样保留，缺省归到「其他」。"""
    text = str(raw or "").strip()
    if not text:
        return "其他"
    return SECTOR_ZH.get(text, text)


class ScrapeError(Exception):
    """抓取或解析失败。消息面向人，直接打印即可。"""


class ThrottledError(ScrapeError):
    """被站点限流（HTTP 429）。

    和「真失败」分开：限流说明请求本身没问题，只是太快了，该等一等再继续，
    而不是原地猛重试 —— 越重试恢复越慢。
    """


# --------------------------------------------------------------------------
# 解析
# --------------------------------------------------------------------------


def extract_rsc_text(html: str) -> str:
    """把页面里所有 RSC 载荷拼成一段文本。

    载荷是 JS 字符串字面量，用 json.loads 解转义比手写 replace 可靠。
    """
    chunks = _PUSH_PATTERN.findall(html)
    if not chunks:
        raise ScrapeError(
            "页面里没有 RSC 载荷：可能被反爬拦截（限流）、或站点改版了页面结构"
        )
    parts = []
    for chunk in chunks:
        try:
            parts.append(json.loads(chunk))
        except json.JSONDecodeError as error:
            raise ScrapeError(f"RSC 载荷不是合法字符串字面量：{error}") from error
    return "".join(parts)


def _match_json(text: str, start: int) -> str:
    """从 start（指向 '{' 或 '['）起找到配对的闭合符，返回包含两端的子串。"""
    opener = text[start]
    closer = "}" if opener == "{" else "]"
    depth = 0
    in_string = False
    escaped = False

    for index in range(start, len(text)):
        char = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char == opener:
            depth += 1
        elif char == closer:
            depth -= 1
            if depth == 0:
                return text[start : index + 1]

    raise ScrapeError("JSON 结构未闭合，页面可能被截断")


def extract_stock(rsc_text: str) -> dict:
    """从 RSC 文本里取出 `"stock":{...}` 这个对象。"""
    marker = '"stock":'
    marker_at = rsc_text.find(marker)
    if marker_at < 0:
        raise ScrapeError("RSC 载荷里没有 stock 对象")

    brace_at = rsc_text.find("{", marker_at + len(marker))
    if brace_at < 0:
        raise ScrapeError("stock 对象后缺少 '{'")

    payload = _match_json(rsc_text, brace_at)
    try:
        stock = json.loads(payload)
    except json.JSONDecodeError as error:
        raise ScrapeError(f"stock 对象解析失败：{error}") from error

    if not stock.get("ticker"):
        raise ScrapeError("stock 对象缺少 ticker")
    return stock


def extract_universe(html: str) -> list[dict]:
    """从股票总览页抽出全部股票：代码、英文名、行业。

    页面首屏只为九十来只股票渲染了链接，完整列表只在 RSC 载荷里，
    所以还是走载荷，不碰 DOM。
    """
    rsc = extract_rsc_text(html)
    marker = '"stocks":'
    marker_at = rsc.find(marker)
    if marker_at < 0:
        raise ScrapeError("RSC 载荷里没有 stocks 列表")

    array_at = rsc.find("[", marker_at + len(marker))
    if array_at < 0:
        raise ScrapeError("stocks 后缺少 '['")

    items = json.loads(_match_json(rsc, array_at))
    if not isinstance(items, list):
        raise ScrapeError("stocks 不是数组")

    universe = []
    seen = set()
    for item in items:
        ticker = str(item.get("ticker") or "").strip().upper()
        if not ticker or ticker in seen:
            continue
        seen.add(ticker)
        universe.append(
            {
                "ticker": ticker,
                "nameEn": item.get("name_en"),
                "sector": translate_sector(item.get("sector")),
            }
        )

    if not universe:
        raise ScrapeError("stocks 列表为空")
    return universe


def infer_session(iso_timestamp: str) -> str:
    """按美东发布时刻推断盘前/盘后。

    站点给的是带偏移的 ISO 时间（如 2027-02-24T16:00:00-05:00），本地小时即美东小时。
    上午归盘前、下午归盘后，与站点自身的 bmo/amc 划分一致。
    """
    if not iso_timestamp or "T" not in iso_timestamp:
        return "unknown"
    try:
        hour = int(iso_timestamp.split("T", 1)[1][:2])
    except ValueError:
        return "unknown"
    return "post-market" if hour >= 12 else "pre-market"


def extract_report_time(iso_timestamp: str) -> str | None:
    """从 ISO 时间里取出 HH:mm（美东），取不到返回 None。

    站点给的 16:00 比「盘后」这种粗粒度标签精确，直接用能少一次误差。
    """
    if not iso_timestamp or "T" not in iso_timestamp:
        return None
    candidate = iso_timestamp.split("T", 1)[1][:5]
    return candidate if re.fullmatch(r"\d{2}:\d{2}", candidate) else None


def to_earnings_record(
    stock: dict,
    zh_names: dict[str, str],
    sector: str | None = None,
    fetched_at: str | None = None,
) -> dict:
    """把 stock 对象转成项目约定的财报记录（见 src/model.mjs）。

    sector 与 fetchedAt 不参与日历生成，但看板要用（分类、LRU 刷新排队）。
    """
    ticker = (stock.get("ticker") or "").strip().upper()
    if not ticker:
        raise ScrapeError("股票记录缺少 ticker")

    next_earnings = stock.get("next_earnings")
    if not next_earnings:
        raise ScrapeError(f"{ticker} 没有下次财报日期（可能已发布或尚未排期）")

    eps_estimate = stock.get("next_eps_est")
    return {
        "ticker": ticker,
        "nameZh": zh_names.get(ticker),
        "nameEn": stock.get("name_en"),
        "sector": sector or stock.get("sector"),
        # ISO 时间自带美东偏移，前 10 位就是美东日期
        "reportDate": next_earnings[:10],
        "session": infer_session(next_earnings),
        "reportTime": extract_report_time(next_earnings),
        "fiscalPeriod": None,
        "epsEstimate": eps_estimate,
        "epsActual": None,
        "source": "afterns",
        "fetchedAt": fetched_at or time.strftime("%Y-%m-%d"),
    }


def load_zh_names(path: Path | str | None = None) -> dict[str, str]:
    """读取 ticker → 中文名映射。文件缺失时返回空表，退化为英文名。"""
    target = Path(path) if path else _DEFAULT_ZH
    if not target.exists():
        return {}
    data = json.loads(target.read_text(encoding="utf-8"))
    return {str(k).upper(): str(v) for k, v in data.items()}


def load_universe(path: Path | str | None = None) -> list[dict]:
    """读取股票池。文件不存在时返回空列表。"""
    target = Path(path) if path else (_REPO_ROOT / "data" / "universe.json")
    if not target.exists():
        return []
    data = json.loads(target.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        return list(data.get("universe") or [])
    return list(data)


def _same_payload(a, b) -> bool:
    """结构相等（与键顺序无关）。用于判断数据是否真的变了。"""
    return json.dumps(a, sort_keys=True, ensure_ascii=False) == json.dumps(
        b, sort_keys=True, ensure_ascii=False
    )


def next_generated_at(
    new_items: list, old_items: list, old_generated_at: str | None, now: str | None = None
) -> str:
    """数据没变就沿用上次的时间戳。

    否则每次抓取都会因为 generatedAt 变化而产出 diff，云端定时任务会天天
    提交一条「只有时间戳不同」的空改动，把 git 历史刷成一堆噪音。
    """
    if old_generated_at and _same_payload(new_items, old_items):
        return old_generated_at
    return now or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def save_universe(
    universe: list[dict], path: Path | str | None = None, now: str | None = None
) -> Path:
    target = Path(path) if path else (_REPO_ROOT / "data" / "universe.json")

    old_list: list = []
    old_at: str | None = None
    if target.exists():
        try:
            previous = json.loads(target.read_text(encoding="utf-8"))
            if isinstance(previous, dict):
                old_list = list(previous.get("universe") or [])
                old_at = previous.get("generatedAt")
            else:
                old_list = list(previous)
        except json.JSONDecodeError:
            old_list, old_at = [], None

    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "generatedAt": next_generated_at(universe, old_list, old_at, now),
        "count": len(universe),
        "universe": universe,
    }
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return target


def plan_refresh(
    universe: list[dict], events: list[dict], limit: int = 0
) -> list[str]:
    """决定这一轮刷新哪些股票。

    优先没抓过的，其次按 fetchedAt 由旧到新。limit=0 表示全部。
    这样每天多次小批量跑，也能保证每只最终都被刷新，且单次请求量可控。
    """
    fetched = {
        str(item.get("ticker")).upper(): str(item.get("fetchedAt") or "")
        for item in events
        if item.get("ticker")
    }
    rows = [(fetched.get(str(item["ticker"]).upper(), ""), str(item["ticker"]).upper()) for item in universe]
    rows.sort(key=lambda pair: (pair[0], pair[1]))
    tickers = [ticker for _, ticker in rows]
    return tickers[:limit] if limit else tickers


def merge_events(existing: list[dict], fresh: list[dict]) -> list[dict]:
    """新抓的覆盖旧的，其余保留 —— 分片刷新靠这个积累全量数据。"""
    by_ticker = {
        str(item.get("ticker")).upper(): item
        for item in existing
        if item.get("ticker")
    }
    for item in fresh:
        ticker = str(item.get("ticker") or "").upper()
        if ticker:
            by_ticker[ticker] = item
    return sorted(
        by_ticker.values(),
        key=lambda item: (item.get("reportDate") or "", item.get("ticker") or ""),
    )


# --------------------------------------------------------------------------
# 抓取
# --------------------------------------------------------------------------


def resolve_proxy(explicit: str | None = None, environ: dict | None = None) -> str | None:
    """决定用哪个代理。优先级：显式参数 > 专用变量 > 系统通用变量。

    国内直连 afterns 常常在 TCP 阶段就超时，因此代理是可用性的一部分，
    不该只依赖环境变量偷偷生效 —— 显式参数更容易排查。
    """
    if explicit and explicit.strip():
        return explicit.strip()

    source = os.environ if environ is None else environ
    for key in (
        "AFTERNS_PROXY",
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ):
        value = source.get(key)
        if value and value.strip():
            return value.strip()
    return None


def _fetch_with_urllib(url: str, timeout: int, proxy: str | None = None) -> str:
    handlers = []
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    opener = urllib.request.build_opener(*handlers)
    request = urllib.request.Request(url, headers=BROWSER_HEADERS)
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as error:
        if error.code == 429:
            raise ThrottledError("HTTP 429（站点限流）") from error
        raise


def _fetch_with_scrapling(url: str, timeout: int, proxy: str | None = None) -> str:
    from scrapling.fetchers import Fetcher  # 延迟导入：没装也能跑降级路径

    page = Fetcher.get(url, timeout=timeout, proxy=proxy)
    status = getattr(page, "status", None)
    if status == 429:
        raise ThrottledError("HTTP 429（站点限流）")
    if status and status != 200:
        raise ScrapeError(f"HTTP {status}")
    return page.html_content


def _brief(error: Exception) -> str:
    """把底层异常压缩成一句人能看懂的话。"""
    text = str(error).strip().replace("\n", " ")
    lowered = text.lower()
    if "timed out" in lowered or "timeout" in lowered:
        return "连接超时（网络到不了站点）"
    if "connection refused" in lowered or "tunnel" in lowered:
        return "连接被拒绝（代理或网络不通）"
    if isinstance(error, ScrapeError):
        return text
    return text[:120]


def _fetch_html(
    url: str,
    *,
    cache_path: Path | None = None,
    cache_hours: float = 12,
    attempts: int = 2,
    timeout: int = 15,
    proxy: str | None = None,
) -> str:
    """抓取 HTML，带磁盘缓存、代理支持与降级重试。

    两条通道依次尝试：标准库 urllib 失败快（无内部重试），scrapling 成功率高
    （浏览器 TLS 指纹）但自带重试会拖时间，所以把它的超时压得更短。
    """
    if cache_path and cache_path.exists():
        age_hours = (time.time() - cache_path.stat().st_mtime) / 3600
        if age_hours < cache_hours:
            return cache_path.read_text(encoding="utf-8", errors="replace")

    channels = (
        ("urllib", lambda: _fetch_with_urllib(url, timeout, proxy)),
        ("scrapling", lambda: _fetch_with_scrapling(url, min(timeout, 10), proxy)),
    )

    failures: list[str] = []
    for attempt in range(1, attempts + 1):
        for name, call in channels:
            try:
                html = call()
            except ThrottledError:
                # 限流不是通道问题，换通道也没用，直接上抛让调用方等一等
                raise
            except Exception as error:  # 两条通道抛的异常类型不同，统一收集
                failures.append(f"{name} {_brief(error)}")
                continue

            if cache_path:
                cache_path.parent.mkdir(parents=True, exist_ok=True)
                cache_path.write_text(html, encoding="utf-8")
            return html

        if attempt < attempts:
            time.sleep(2**attempt)

    hint = "；可用 --proxy http://127.0.0.1:7890 指定代理" if not proxy else ""
    raise ScrapeError(f"抓取失败（{' / '.join(failures[-2:])}）{hint}")


def fetch_stock_html(
    ticker: str,
    *,
    cache_dir: Path | str | None = None,
    cache_hours: float = 12,
    attempts: int = 2,
    timeout: int = 15,
    proxy: str | None = None,
) -> str:
    """抓取个股页 HTML。"""
    cache_path = Path(cache_dir) / f"{ticker.upper()}.html" if cache_dir else None
    return _fetch_html(
        BASE_URL.format(ticker=ticker.upper()),
        cache_path=cache_path,
        cache_hours=cache_hours,
        attempts=attempts,
        timeout=timeout,
        proxy=proxy,
    )


def fetch_universe(
    *,
    cache_dir: Path | str | None = None,
    cache_hours: float = 24,
    attempts: int = 2,
    timeout: int = 20,
    proxy: str | None = None,
) -> list[dict]:
    """抓取股票总览页，拿到全部股票的代码、英文名与行业。"""
    cache_path = Path(cache_dir) / "stocks.html" if cache_dir else None
    html = _fetch_html(
        STOCKS_URL,
        cache_path=cache_path,
        cache_hours=cache_hours,
        attempts=attempts,
        timeout=timeout,
        proxy=proxy,
    )
    return extract_universe(html)


# --------------------------------------------------------------------------
# 命令行
# --------------------------------------------------------------------------


def build_events(
    tickers: list[str],
    *,
    zh_names: dict[str, str] | None = None,
    sectors: dict[str, str] | None = None,
    cache_dir: Path | str | None = None,
    delay: float = 2.0,
    proxy: str | None = None,
    timeout: int = 15,
    throttle_wait: float = 30.0,
    throttle_retries: int = 1,
    fetch=None,
    on_progress=None,
    sleeper=time.sleep,
) -> tuple[list[dict], list[str]]:
    """批量取多只股票的下次财报。单只失败不影响整体，只记录警告。

    限流（429）与真失败分开处理：限流等一下再试一次，失败则原地放弃。
    """
    zh_names = zh_names or {}
    sectors = sectors or {}
    fetch = fetch or fetch_stock_html

    events: list[dict] = []
    warnings: list[str] = []

    for index, ticker in enumerate(tickers):
        if index and delay:
            time.sleep(delay)  # 主动限速，避免触发站点限流
        ticker = ticker.strip().upper()
        if not ticker:
            continue

        html = None
        for attempt in range(throttle_retries + 1):
            try:
                html = fetch(ticker, cache_dir=cache_dir, proxy=proxy, timeout=timeout)
                break
            except ThrottledError as error:
                # 被限流就退避等待，别原地猛重试 —— 那只会让恢复更慢
                if attempt < throttle_retries:
                    sleeper(throttle_wait)
                    continue
                warnings.append(f"{ticker}：{error}，已跳过")
            except Exception as error:
                warnings.append(f"{ticker}：{error}")
                break

        if html is not None:
            try:
                stock = extract_stock(extract_rsc_text(html))
                events.append(
                    to_earnings_record(stock, zh_names, sector=sectors.get(ticker))
                )
            except Exception as error:
                warnings.append(f"{ticker}：{error}")

        if on_progress:
            on_progress(index + 1, len(tickers), ticker)

    events.sort(key=lambda item: (item["reportDate"], item["ticker"]))
    return events, warnings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="抓取 AFTERNS 美股财报日期",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "示例：\n"
            "  # 只更新股票池（1 次请求）\n"
            "  python -m scraper.afterns --universe-only --proxy http://127.0.0.1:7890\n"
            "  # 抓全部股票（首轮可用 --limit 0）\n"
            "  python -m scraper.afterns --all --limit 0 --proxy http://127.0.0.1:7890\n"
            "  # 分片刷新：每轮只抓最久没更新的 80 只\n"
            "  python -m scraper.afterns --all --limit 80 --proxy http://127.0.0.1:7890\n"
            "  # 临时抓几只\n"
            "  python -m scraper.afterns --tickers NVDA,AAPL\n"
        ),
    )
    parser.add_argument("--tickers", default=None, help="逗号分隔的股票代码")
    parser.add_argument(
        "--all",
        action="store_true",
        help="按股票池抓取（优先没抓过的、再按最久未更新排序）",
    )
    parser.add_argument(
        "--universe-only", action="store_true", help="只更新股票池，不抓个股"
    )
    parser.add_argument(
        "--limit", type=int, default=0, help="本轮最多抓多少只，0 表示全部"
    )
    parser.add_argument("--out", default="data/events.json", help="事件输出路径")
    parser.add_argument(
        "--universe", default="data/universe.json", help="股票池文件路径"
    )
    parser.add_argument("--cache-dir", default=".cache/afterns", help="HTML 缓存目录")
    parser.add_argument("--zh", default=None, help="ticker→中文名 JSON")
    parser.add_argument("--delay", type=float, default=2.0, help="请求间隔秒数")
    parser.add_argument(
        "--proxy",
        default=None,
        help="代理地址，如 http://127.0.0.1:7890；缺省读 AFTERNS_PROXY / HTTPS_PROXY",
    )
    parser.add_argument("--timeout", type=int, default=15, help="单次请求超时秒数")
    args = parser.parse_args(argv)

    proxy = resolve_proxy(args.proxy)
    if proxy:
        print(f"使用代理：{proxy}")

    needs_fetch = args.tickers or args.all or args.universe_only
    if not needs_fetch:
        parser.error("需要指定 --tickers、--all 或 --universe-only 之一")

    # 1) 股票池
    universe = load_universe(args.universe)
    if args.all or args.universe_only or not universe:
        try:
            universe = fetch_universe(
                cache_dir=args.cache_dir,
                proxy=proxy,
                timeout=max(args.timeout, 20),
            )
        except ScrapeError as error:
            if not universe:
                print(f"股票池抓取失败：{error}", file=sys.stderr)
                return 1
            # 仓库里已有上一份股票池：继续用，别因为刷新失败就整轮放弃
            print(
                f"股票池更新失败，沿用已有的 {len(universe)} 只：{error}",
                file=sys.stderr,
            )
        else:
            saved = save_universe(universe, args.universe)
            print(f"股票池 {len(universe)} 只 → {saved}")

    if args.universe_only:
        return 0

    # 2) 决定抓哪些
    if args.all:
        existing_doc = load_events_doc(args.out)
        existing = list(existing_doc.get("events") or [])
        targets = plan_refresh(universe, existing, args.limit)
        print(f"本轮计划抓取 {len(targets)} 只（股票池共 {len(universe)} 只）")
    else:
        targets = [item for item in args.tickers.split(",") if item.strip()]
        existing_doc = load_events_doc(args.out)
        existing = list(existing_doc.get("events") or [])

    if not targets:
        print("没有可抓取的股票代码", file=sys.stderr)
        return 1

    sectors = {item["ticker"]: item.get("sector") for item in universe}

    def progress(done: int, total: int, ticker: str) -> None:
        if done % 10 == 0 or done == total:
            print(f"  进度 {done}/{total}（刚完成 {ticker}）", flush=True)

    events, warnings = build_events(
        targets,
        zh_names=load_zh_names(args.zh),
        sectors=sectors,
        cache_dir=args.cache_dir,
        delay=args.delay,
        proxy=proxy,
        timeout=args.timeout,
        on_progress=progress,
    )

    for message in warnings:
        print(f"跳过：{message}", file=sys.stderr)

    if not events and not existing:
        print("没有任何可用事件，未写入文件", file=sys.stderr)
        return 1

    merged = merge_events(existing, events)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "generatedAt": next_generated_at(
            merged, existing, existing_doc.get("generatedAt")
        ),
        "events": merged,
    }
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"本轮新增/更新 {len(events)} 条，累计 {len(merged)} 条 → {out_path}")
    if warnings:
        print(f"跳过 {len(warnings)} 只")
    return 0


def load_events_doc(path: Path | str) -> dict:
    """读事件文件，返回完整文档（需要 generatedAt 判断数据是否变化）。"""
    target = Path(path)
    if not target.exists():
        return {}
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {}
    return data if isinstance(data, dict) else {"events": list(data)}


def load_events(path: Path | str) -> list[dict]:
    return list(load_events_doc(path).get("events") or [])


if __name__ == "__main__":
    raise SystemExit(main())
