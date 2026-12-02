"""端到端契约测试：抓取器产出的记录，必须能被 Node 侧的模型接受。

这里不重复测字段内容，只保证两边对同一份数据格式达成一致 —— 字段名写错、
时间格式不一致这种问题，单侧测试都发现不了。
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from scraper.afterns import extract_rsc_text, extract_stock, load_zh_names, to_earnings_record

REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURE = Path(__file__).parent / "fixtures" / "stock_nvda.html"


@pytest.fixture(scope="module")
def record() -> dict:
    html = FIXTURE.read_text(encoding="utf-8")
    stock = extract_stock(extract_rsc_text(html))
    return to_earnings_record(stock, load_zh_names())


class TestRecordContract:
    def test_字段集合与模型一致(self, record: dict):
        assert set(record) == {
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

    def test_日期是YYYY_MM_DD(self, record: dict):
        assert len(record["reportDate"]) == 10
        assert record["reportDate"][4] == "-" and record["reportDate"][7] == "-"

    def test_时刻是HH_MM(self, record: dict):
        assert record["reportTime"] == "16:00"

    def test_时段是模型认得的枚举(self, record: dict):
        assert record["session"] in {"pre-market", "post-market", "unknown"}


@pytest.mark.skipif(
    shutil.which("node") is None, reason="需要 node 才能验证跨语言契约"
)
class TestNodeAcceptsRecord:
    def test_Node侧模型能吃下这条记录(self, record: dict, tmp_path: Path):
        payload = tmp_path / "events.json"
        payload.write_text(
            json.dumps({"events": [record]}, ensure_ascii=False), encoding="utf-8"
        )
        output = tmp_path / "out.ics"

        result = subprocess.run(
            ["node", "src/cli.mjs", "--input", str(payload), "--output", str(output)],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=60,
        )

        assert result.returncode == 0, result.stderr
        ics = output.read_text(encoding="utf-8")
        assert "BEGIN:VEVENT" in ics
        assert "英伟达（NVDA）" in ics
        # 站点给的精确时刻 16:00 美东 = 21:00 UTC
        assert "DTSTART:20270224T210000Z" in ics
