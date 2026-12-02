"""Nasdaq 日历抓取的解析测试。

夹具 nasdaq_day.json 是真实响应裁剪（保留结构，只留 6 行），
断言只针对解析逻辑，不访问网络。
"""

import json
from datetime import date
from pathlib import Path

import pytest

from scraper.nasdaq import (
    build_records,
    date_range,
    parse_day,
    parse_money,
    session_from,
)

FIXTURE = Path(__file__).parent / "fixtures" / "nasdaq_day.json"


@pytest.fixture(scope="module")
def payload() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


class TestParseMoney:
    @pytest.mark.parametrize(
        "raw,expected",
        [
            ("$2.41", 2.41),
            ("$-0.12", -0.12),
            ("$1,234.50", 1234.5),
            ("2.41", 2.41),
            ("", None),
            ("-", None),
            ("--", None),
            ("N/A", None),
            (None, None),
            ("abc", None),
        ],
    )
    def test_解析(self, raw, expected):
        assert parse_money(raw) == expected

    def test_缺失值不能变成零(self):
        # 若当成 0，会导致「实际 EPS 0.00 超预期」这种荒谬判断
        assert parse_money("") is None
        assert parse_money("") != 0


class TestSessionFrom:
    @pytest.mark.parametrize(
        "raw,expected",
        [
            ("time-pre-market", "pre-market"),
            ("time-after-hours", "post-market"),
            ("time-not-supplied", "unknown"),
            ("", "unknown"),
            (None, "unknown"),
        ],
    )
    def test_映射(self, raw, expected):
        assert session_from(raw) == expected


class TestParseDay:
    def test_解析出行(self, payload: dict):
        rows = parse_day(payload, "2026-12-02")
        assert len(rows) == 6
        first = rows[0]
        assert first["ticker"] == "CRM"
        assert first["session"] == "post-market"
        assert first["epsEstimate"] == 2.41
        assert first["reportDate"] == "2026-12-02"

    def test_空响应不报错(self):
        assert parse_day({}, "2026-12-02") == []
        assert parse_day({"data": {}}, "2026-12-02") == []
        assert parse_day({"data": {"rows": []}}, "2026-12-02") == []


class TestBuildRecords:
    def setUp(self):
        pass

    def _rows(self, payload: dict, day: str):
        return (day, parse_day(payload, day))

    def test_只保留股票池内的公司(self, payload: dict):
        universe = [{"ticker": "CRM", "sector": "IT", "nameEn": "Salesforce, Inc."}]
        records = build_records(
            [self._rows(payload, "2026-12-02")], universe, {"CRM": "赛富时"}
        )
        assert [r["ticker"] for r in records] == ["CRM"]
        assert records[0]["nameZh"] == "赛富时"
        assert records[0]["sector"] == "IT"
        assert records[0]["source"] == "nasdaq"

    def test_没有股票池时收录全部(self, payload: dict):
        records = build_records([self._rows(payload, "2026-12-02")], [], {})
        assert len(records) == 6

    def test_同一只股票只保留最近一次(self, payload: dict):
        rows_early = [{"ticker": "CRM", "nameEn": "Salesforce", "reportDate": "2026-12-02", "session": "post-market", "epsEstimate": 2.41}]
        rows_late = [{"ticker": "CRM", "nameEn": "Salesforce", "reportDate": "2027-03-01", "session": "post-market", "epsEstimate": 2.6}]
        records = build_records(
            [("2026-12-02", rows_early), ("2027-03-01", rows_late)], [], {}
        )
        assert len(records) == 1
        assert records[0]["reportDate"] == "2026-12-02", "先到的（更近的）优先"

    def test_按日期排序(self, payload: dict):
        rows_a = [{"ticker": "ZZZ", "nameEn": "Z", "reportDate": "2026-12-05", "session": "unknown", "epsEstimate": None}]
        rows_b = [{"ticker": "AAA", "nameEn": "A", "reportDate": "2026-12-03", "session": "unknown", "epsEstimate": None}]
        records = build_records([("2026-12-05", rows_a), ("2026-12-03", rows_b)], [], {})
        assert [r["ticker"] for r in records] == ["AAA", "ZZZ"]

    def test_字段与项目模型一致(self, payload: dict):
        records = build_records([self._rows(payload, "2026-12-02")], [], {})
        assert set(records[0]) == {
            "ticker",
            "nameZh",
            "nameEn",
            "sector",
            "reportDate",
            "session",
            "reportTime",
            "fiscalPeriod",
            "epsEstimate",
            "epsActual",
            "source",
            "fetchedAt",
        }


class TestDateRange:
    def test_含起始日(self):
        days = date_range(date(2026, 12, 1), 3)
        assert days == ["2026-12-01", "2026-12-02", "2026-12-03"]

    def test_跨月(self):
        days = date_range(date(2026, 12, 30), 3)
        assert days == ["2026-12-30", "2026-12-31", "2027-01-01"]

    def test_零天返回空(self):
        assert date_range(date(2026, 12, 1), 0) == []
