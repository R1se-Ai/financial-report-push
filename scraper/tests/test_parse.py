"""解析器测试。

夹具 stock_nvda.html 是从真实页面裁剪出来的：只保留三段 RSC 脚本，
其余 DOM 全部丢弃 —— 因为解析器本来就只依赖 RSC 载荷，不依赖样式结构。
"""

import json
import time
from pathlib import Path

import pytest

from scraper.afterns import (
    ScrapeError,
    ThrottledError,
    build_events,
    extract_rsc_text,
    extract_stock,
    extract_universe,
    infer_session,
    load_zh_names,
    merge_events,
    next_generated_at,
    plan_refresh,
    resolve_proxy,
    save_universe,
    to_earnings_record,
    translate_sector,
)

FIXTURE = Path(__file__).parent / "fixtures" / "stock_nvda.html"


@pytest.fixture(scope="module")
def html() -> str:
    return FIXTURE.read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def rsc(html: str) -> str:
    return extract_rsc_text(html)


@pytest.fixture(scope="module")
def stock(rsc: str) -> dict:
    return extract_stock(rsc)


class TestExtractRscText:
    def test_拼接出载荷内容(self, rsc: str):
        assert len(rsc) > 1000
        assert '"next_earnings"' in rsc

    def test_去掉转义(self, rsc: str):
        # 解转义后字段名是裸引号；未解转义时会是 \"next_earnings\"
        assert '"next_earnings"' in rsc
        assert '\\"next_earnings\\"' not in rsc

    def test_没有载荷时报错(self):
        with pytest.raises(ScrapeError, match="RSC"):
            extract_rsc_text("<html><body>被拦截了</body></html>")


class TestExtractStock:
    def test_读取基本信息(self, stock: dict):
        assert stock["ticker"] == "NVDA"
        assert stock["name_en"] == "NVIDIA Corporation"
        assert stock["sector"] == "IT"

    def test_包含历史财报(self, stock: dict):
        assert len(stock["events"]) == 12
        latest = stock["events"][-1]
        assert latest["announce_date"] == "2026-11-17"
        assert latest["session"] == "amc"

    def test_给出下次财报时间与预期(self, stock: dict):
        assert stock["next_earnings"] == "2027-02-24T16:00:00-05:00"
        assert stock["next_eps_est"] == 2.88

    def test_缺少对象时报错(self):
        with pytest.raises(ScrapeError, match="stock"):
            extract_stock('["$","div",null,{}]')


class TestInferSession:
    @pytest.mark.parametrize(
        "timestamp,expected",
        [
            ("2027-02-24T16:00:00-05:00", "post-market"),
            ("2026-05-21T08:00:00-04:00", "pre-market"),
            ("2026-05-21T07:30:00-04:00", "pre-market"),
            ("", "unknown"),
            ("2026-05-21", "unknown"),
        ],
    )
    def test_按时段推断(self, timestamp: str, expected: str):
        assert infer_session(timestamp) == expected


class TestToEarningsRecord:
    def test_映射为项目记录格式(self, stock: dict):
        record = to_earnings_record(
            stock, {"NVDA": "英伟达"}, sector="IT", fetched_at="2026-12-02"
        )
        assert record == {
            "ticker": "NVDA",
            "nameZh": "英伟达",
            "nameEn": "NVIDIA Corporation",
            "sector": "IT",
            "reportDate": "2027-02-24",
            "session": "post-market",
            "reportTime": "16:00",
            "fiscalPeriod": None,
            "epsEstimate": 2.88,
            "epsActual": None,
            "source": "afterns",
            "fetchedAt": "2026-12-02",
        }

    def test_没有中文名时置空由调用方退化(self, stock: dict):
        record = to_earnings_record(stock, {})
        assert record["nameZh"] is None
        assert record["nameEn"] == "NVIDIA Corporation"

    def test_缺少下次日期时报错(self, stock: dict):
        broken = dict(stock)
        broken["next_earnings"] = None
        with pytest.raises(ScrapeError, match="下次财报日期"):
            to_earnings_record(broken, {})

    def test_未知时段归为unknown(self, stock: dict):
        broken = dict(stock)
        broken["next_earnings"] = "2027-02-24"
        assert to_earnings_record(broken, {})["session"] == "unknown"


class TestZhNames:
    def test_读取仓库内置映射(self):
        names = load_zh_names()
        assert names["NVDA"] == "英伟达"
        assert names["AAPL"] == "苹果"

    def test_键统一大写(self):
        names = load_zh_names()
        assert all(key == key.upper() for key in names)

    def test_文件缺失时返回空表(self, tmp_path: Path):
        assert load_zh_names(tmp_path / "missing.json") == {}


class TestResolveProxy:
    def test_显式参数优先于环境变量(self):
        env = {"HTTPS_PROXY": "http://env:8080"}
        assert resolve_proxy("http://cli:7890", env) == "http://cli:7890"

    def test_没有显式参数时读环境变量(self):
        assert resolve_proxy(None, {"HTTPS_PROXY": "http://env:8080"}) == "http://env:8080"
        assert resolve_proxy(None, {"https_proxy": "http://env:8080"}) == "http://env:8080"

    def test_专用变量优先于通用变量(self):
        env = {"AFTERNS_PROXY": "http://专用:1", "HTTPS_PROXY": "http://通用:2"}
        assert resolve_proxy(None, env) == "http://专用:1"

    def test_都没有时返回None(self):
        assert resolve_proxy(None, {}) is None
        assert resolve_proxy("   ", {}) is None


class TestBuildEvents:
    def test_单只失败不影响其他(self, html: str):
        def fake_fetch(ticker, cache_dir=None, proxy=None, timeout=None):
            if ticker == "BAD":
                raise ScrapeError("模拟抓取失败")
            return html

        events, warnings = build_events(
            ["NVDA", "BAD"], zh_names={"NVDA": "英伟达"}, delay=0, fetch=fake_fetch
        )
        assert len(events) == 1
        assert events[0]["ticker"] == "NVDA"
        assert len(warnings) == 1
        assert "BAD" in warnings[0]

    def test_全部失败时返回空列表(self):
        def fake_fetch(ticker, cache_dir=None, proxy=None, timeout=None):
            raise ScrapeError("全挂了")

        events, warnings = build_events(["NVDA"], delay=0, fetch=fake_fetch)
        assert events == []
        assert warnings

    def test_按日期排序(self, html: str):
        def fake_fetch(ticker, cache_dir=None, proxy=None, timeout=None):
            return html

        events, _ = build_events(["NVDA", "NVDA"], delay=0, fetch=fake_fetch)
        dates = [item["reportDate"] for item in events]
        assert dates == sorted(dates)


STOCKS_FIXTURE = Path(__file__).parent / "fixtures" / "stocks.html"
EMPTY_STOCKS_HTML = '<script>self.__next_f.push([1,"{\\"x\\":1}"])</script>'


@pytest.fixture(scope="module")
def universe() -> list[dict]:
    return extract_universe(STOCKS_FIXTURE.read_text(encoding="utf-8"))


class TestExtractUniverse:
    def test_拿到全部股票(self, universe: list[dict]):
        assert len(universe) == 311

    def test_字段齐全(self, universe: list[dict]):
        assert universe[0] == {"ticker": "AAPL", "nameEn": "Apple Inc.", "sector": "IT"}

    def test_行业名翻成中文(self, universe: list[dict]):
        sectors = {item["sector"] for item in universe}
        assert "工业" in sectors
        assert "可选消费" in sectors
        assert "임의소비재" not in sectors

    def test_没有重复代码(self, universe: list[dict]):
        tickers = [item["ticker"] for item in universe]
        assert len(tickers) == len(set(tickers))

    def test_缺少列表时报错(self):
        with pytest.raises(ScrapeError, match="stocks"):
            extract_universe(EMPTY_STOCKS_HTML)


class TestTranslateSector:
    @pytest.mark.parametrize(
        "raw,expected",
        [
            ("IT", "IT"),
            ("산업재", "工业"),
            ("임의소비재", "可选消费"),
            ("소재", "材料"),
            ("기타", "其他"),
            ("Unknown Sector", "Unknown Sector"),
            (None, "其他"),
            ("", "其他"),
        ],
    )
    def test_映射(self, raw, expected):
        assert translate_sector(raw) == expected


class TestPlanRefresh:
    def test_没抓过的排最前(self):
        universe = [{"ticker": "A"}, {"ticker": "B"}, {"ticker": "C"}]
        events = [{"ticker": "B", "fetchedAt": "2026-12-01"}]
        assert plan_refresh(universe, events) == ["A", "C", "B"]

    def test_按抓取时间由旧到新(self):
        universe = [{"ticker": "A"}, {"ticker": "B"}]
        events = [
            {"ticker": "A", "fetchedAt": "2026-12-02"},
            {"ticker": "B", "fetchedAt": "2026-11-01"},
        ]
        assert plan_refresh(universe, events) == ["B", "A"]

    def test_limit截断(self):
        universe = [{"ticker": f"T{i}"} for i in range(5)]
        assert len(plan_refresh(universe, [], limit=2)) == 2

    def test_limit为零表示全部(self):
        universe = [{"ticker": f"T{i}"} for i in range(5)]
        assert len(plan_refresh(universe, [], limit=0)) == 5


class TestMergeEvents:
    def test_新数据覆盖旧数据且保留其他(self):
        existing = [
            {"ticker": "A", "reportDate": "2027-01-01", "epsEstimate": 1.0},
            {"ticker": "B", "reportDate": "2027-02-01", "epsEstimate": 2.0},
        ]
        fresh = [{"ticker": "B", "reportDate": "2027-02-01", "epsEstimate": 2.5}]
        merged = merge_events(existing, fresh)
        assert {m["ticker"]: m["epsEstimate"] for m in merged} == {"A": 1.0, "B": 2.5}

    def test_按财报日期排序(self):
        existing = [{"ticker": "B", "reportDate": "2027-03-01"}]
        fresh = [{"ticker": "A", "reportDate": "2027-01-01"}]
        merged = merge_events(existing, fresh)
        assert [m["ticker"] for m in merged] == ["A", "B"]

    def test_空输入返回空列表(self):
        assert merge_events([], []) == []


class TestGeneratedAt:
    def test_数据没变时沿用旧时间戳(self):
        items = [{"ticker": "A", "sector": "IT"}]
        assert next_generated_at(items, items, "2026-01-01T00:00:00Z") == "2026-01-01T00:00:00Z"

    def test_数据变了就更新时间戳(self):
        assert next_generated_at([{"ticker": "A"}], [], "old", now="NEW") == "NEW"

    def test_没有旧时间戳时生成新的(self):
        assert next_generated_at([{"ticker": "A"}], [], None).endswith("Z")

    def test_键顺序不影响判断(self):
        assert next_generated_at([{"a": 1, "b": 2}], [{"b": 2, "a": 1}], "old") == "old"


class TestSaveUniverseStability:
    def test_重复保存相同数据不改变时间戳(self, tmp_path: Path):
        target = tmp_path / "u.json"
        universe = [{"ticker": "AAPL", "nameEn": "Apple", "sector": "IT"}]

        save_universe(universe, target)
        first = json.loads(target.read_text(encoding="utf-8"))["generatedAt"]
        time.sleep(0.01)
        save_universe(universe, target)
        second = json.loads(target.read_text(encoding="utf-8"))["generatedAt"]

        assert first == second

    def test_数据变化时更新时间戳(self, tmp_path: Path):
        target = tmp_path / "u.json"
        save_universe([{"ticker": "AAPL"}], target, now="2026-12-02T10:00:00Z")
        first = json.loads(target.read_text(encoding="utf-8"))["generatedAt"]
        save_universe(
            [{"ticker": "AAPL"}, {"ticker": "NVDA"}], target, now="2026-12-02T11:00:00Z"
        )
        second = json.loads(target.read_text(encoding="utf-8"))["generatedAt"]

        assert first == "2026-12-02T10:00:00Z"
        assert second == "2026-12-02T11:00:00Z"

    def test_文件损坏时能重建(self, tmp_path: Path):
        target = tmp_path / "u.json"
        target.write_text("{ 坏掉的 json", encoding="utf-8")
        save_universe([{"ticker": "AAPL"}], target)
        assert json.loads(target.read_text(encoding="utf-8"))["count"] == 1


class TestMainResilience:
    def test_股票池抓取失败时沿用已有文件(self, tmp_path, monkeypatch, capsys):
        """云端定时任务里，刷新股票池失败不该让整轮抓取作废。"""
        import scraper.afterns as mod

        universe_file = tmp_path / "universe.json"
        universe_file.write_text(
            json.dumps({"universe": [{"ticker": "NVDA", "sector": "IT"}]}), encoding="utf-8"
        )

        def boom(**kwargs):
            raise mod.ScrapeError("模拟限流")

        monkeypatch.setattr(mod, "fetch_universe", boom)
        monkeypatch.setattr(mod, "load_zh_names", lambda *a, **k: {})
        monkeypatch.setattr(
            mod,
            "build_events",
            lambda tickers, **kwargs: ([{"ticker": "NVDA"}], []),
        )

        out = tmp_path / "events.json"
        code = mod.main(
            [
                "--all",
                "--limit",
                "1",
                "--universe",
                str(universe_file),
                "--out",
                str(out),
                "--delay",
                "0",
            ]
        )

        assert code == 0, "股票池刷新失败不应该让整轮失败"
        assert out.exists()
        assert "沿用已有" in capsys.readouterr().err

    def test_没有股票池且抓取失败才退出(self, tmp_path, monkeypatch):
        import scraper.afterns as mod

        def boom(**kwargs):
            raise mod.ScrapeError("模拟限流")

        monkeypatch.setattr(mod, "fetch_universe", boom)
        monkeypatch.setattr(mod, "load_universe", lambda *a, **k: [])

        code = mod.main(
            ["--all", "--universe", str(tmp_path / "none.json"), "--out", str(tmp_path / "e.json")]
        )
        assert code == 1


class TestThrottleHandling:
    """限流要退避、要能重试；普通失败不该白等半分钟。"""

    def _html(self) -> str:
        return (Path(__file__).parent / "fixtures" / "stock_nvda.html").read_text(
            encoding="utf-8"
        )

    def test_限流后等待再试一次能成功(self):
        calls = {"n": 0}

        def fake_fetch(ticker, cache_dir=None, proxy=None, timeout=None):
            calls["n"] += 1
            if calls["n"] == 1:
                raise ThrottledError("HTTP 429（站点限流）")
            return self._html()

        slept: list[float] = []
        events, warnings = build_events(
            ["NVDA"],
            delay=0,
            fetch=fake_fetch,
            sleeper=lambda seconds: slept.append(seconds),
        )

        assert len(events) == 1
        assert warnings == []
        assert slept == [30.0]

    def test_连续限流则跳过并记录(self):
        def fake_fetch(ticker, cache_dir=None, proxy=None, timeout=None):
            raise ThrottledError("HTTP 429（站点限流）")

        slept: list[float] = []
        events, warnings = build_events(
            ["NVDA"],
            delay=0,
            fetch=fake_fetch,
            sleeper=lambda seconds: slept.append(seconds),
        )

        assert events == []
        assert len(slept) == 1, "只该退避一次，不能无限重试"
        assert "429" in warnings[0]

    def test_普通失败不触发等待(self):
        def fake_fetch(ticker, cache_dir=None, proxy=None, timeout=None):
            raise ScrapeError("连接超时")

        slept: list[float] = []
        build_events(
            ["NVDA"],
            delay=0,
            fetch=fake_fetch,
            sleeper=lambda seconds: slept.append(seconds),
        )

        assert slept == [], "非限流失败等 30 秒纯属浪费时间"

    def test_可以调整退避时长(self):
        def fake_fetch(ticker, cache_dir=None, proxy=None, timeout=None):
            raise ThrottledError("HTTP 429（站点限流）")

        slept: list[float] = []
        build_events(
            ["NVDA"],
            delay=0,
            fetch=fake_fetch,
            throttle_wait=5.0,
            sleeper=lambda seconds: slept.append(seconds),
        )

        assert slept == [5.0]
