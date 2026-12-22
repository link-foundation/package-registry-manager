from datetime import datetime, timezone
import unittest

from dependabot_health import stuck


class DependabotHealth(unittest.TestCase):
    def test_only_stale_or_repeatedly_rebasing_bot_prs_on_any_page(self):
        now = datetime(2026, 12, 22, tzinfo=timezone.utc)
        pr = dict(number=1, user=dict(login="dependabot[bot]"),
                  created_at="2026-12-08T00:00:00Z", body=None)
        old = dict(pr, number=2, created_at="2026-12-07T00:00:00Z")
        banner = "Dependabot is rebasing this PR"
        pages = [[pr, dict(old, user=dict(login="alice"))],
                 [old, dict(pr, body=banner * 2), dict(pr, number=3, body=banner * 3)]]
        self.assertEqual(list(stuck(pages, now)), [
            "PR #2 open 15 days with 0 rebase banners",
            "PR #3 open 14 days with 3 rebase banners",
        ])
        with self.assertRaises(ValueError):
            list(stuck([], now))
