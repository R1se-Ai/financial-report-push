"""校验 .github/workflows 里的自动化配置。

放在 scraper/tests 下是因为仓库只有 pytest 这一个 Python 测试入口，
再造一套命令反而增加「该跑哪个」的歧义。

YAML 本身容易写错（缩进、键名），而写错的表现是「到点没跑」——
这种沉默失败很难发现，所以用测试把关键结构钉住。
"""

from pathlib import Path

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = REPO_ROOT / ".github" / "workflows" / "update.yml"


@pytest.fixture(scope="module")
def workflow() -> dict:
    return yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def trigger(workflow: dict) -> dict:
    # YAML 1.1 会把裸 on 解析成布尔 True，这里两种都兼容
    return workflow.get("on") or workflow.get(True)


@pytest.fixture(scope="module")
def steps(workflow: dict) -> list[dict]:
    return workflow["jobs"]["update"]["steps"]


def _step_named(steps: list[dict], keyword: str) -> dict:
    for step in steps:
        if keyword in (step.get("name") or ""):
            return step
    raise AssertionError(f"没有找到名称包含「{keyword}」的步骤")


class TestTrigger:
    def test_每天一次定时(self, trigger: dict):
        crons = [item["cron"] for item in trigger["schedule"]]
        assert len(crons) == 1
        assert crons[0] == "0 0 * * *"

    def test_支持手动触发(self, trigger: dict):
        assert "workflow_dispatch" in trigger


class TestJob:
    def test_跑在最新Ubuntu(self, workflow: dict):
        assert workflow["jobs"]["update"]["runs-on"] == "ubuntu-latest"

    def test_有超时上限(self, workflow: dict):
        assert workflow["jobs"]["update"]["timeout-minutes"] <= 60

    def test_允许写回仓库(self, workflow: dict):
        assert workflow["permissions"]["contents"] == "write"

    def test_设置并发锁避免两次抓取打架(self, workflow: dict):
        assert workflow["concurrency"]["group"]


class TestSteps:
    def test_先跑测试再抓取(self, steps: list[dict]):
        names = [step.get("name") or "" for step in steps]
        test_at = next(i for i, n in enumerate(names) if "跑测试" in n)
        fetch_at = next(i for i, n in enumerate(names) if "抓取" in n)
        assert test_at < fetch_at, "测试必须在抓取之前，红了就不该继续"

    def test_测试包含两套(self, steps: list[dict]):
        run = _step_named(steps, "跑测试")["run"]
        assert "npm test" in run
        assert "pytest" in run

    def test_抓取用Nasdaq且带限速(self, steps: list[dict]):
        run = _step_named(steps, "抓取")["run"]
        assert "scraper.nasdaq" in run
        assert "--days" in run
        assert "--delay" in run

    def test_提交只在有变化时发生(self, steps: list[dict]):
        run = _step_named(steps, "提交")["run"]
        assert "git diff --staged --quiet" in run
        assert "git push" in run

    def test_部署用wrangler且带凭据(self, steps: list[dict]):
        step = _step_named(steps, "部署到")
        assert "wrangler pages deploy" in step["run"]
        env = step["env"]
        assert "CLOUDFLARE_API_TOKEN" in env
        assert "CLOUDFLARE_ACCOUNT_ID" in env

    def test_代理是可选的(self, steps: list[dict]):
        # 有 secret 才传 --proxy，避免空值被当成代理地址
        step = _step_named(steps, "抓取")
        assert "secrets.AFTERNS_PROXY" in step["env"]["AFTERNS_PROXY"]
        assert '-n "$AFTERNS_PROXY"' in step["run"]
