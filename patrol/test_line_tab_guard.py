import importlib.util
import pathlib
import sys
import unittest
from unittest import mock


SCRIPT = pathlib.Path(__file__).with_name("line_tab_guard.py")
SPEC = importlib.util.spec_from_file_location("line_tab_guard", SCRIPT)
GUARD = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
sys.modules[SPEC.name] = GUARD
SPEC.loader.exec_module(GUARD)


class EmptyLocator:
    @property
    def first(self):
        return self

    def is_visible(self, timeout=0):
        return False


class FakePage:
    def __init__(self, url, api_status=200, valid_json=True, goto_url=None):
        self.url = url
        self.api_status = api_status
        self.valid_json = valid_json
        self.goto_url = goto_url
        self.closed = False

    def locator(self, selector):
        return EmptyLocator()

    def evaluate(self, script, args):
        return {"status": self.api_status, "validJson": self.valid_json}

    def goto(self, url, **kwargs):
        self.url = self.goto_url or url

    def wait_for_timeout(self, value):
        pass

    def is_closed(self):
        return self.closed

    def close(self):
        self.closed = True


class FakeContext:
    def __init__(self, pages, new_page):
        self.pages = pages
        self._new_page = new_page
        self.new_page_calls = 0

    def new_page(self):
        self.new_page_calls += 1
        self.pages.append(self._new_page)
        return self._new_page


class GuardTests(unittest.TestCase):
    def test_unresponsive_existing_tab_does_not_open_another(self):
        page = FakePage('https://chat.line.biz/bot', api_status=503)
        context = FakeContext([page], FakePage('about:blank'))
        self.assertEqual(GUARD.ensure_line_tab(context, 'bot').status, 'UNDETERMINED')
        self.assertEqual(context.new_page_calls, 0)

    def test_existing_authenticated_tab_is_reused(self):
        page = FakePage("https://chat.line.biz/bot/chat/guest")
        context = FakeContext([page], FakePage("about:blank"))
        result = GUARD.ensure_line_tab(context, "bot")
        self.assertEqual(result.status, "LOGIN_OK")
        self.assertEqual(context.new_page_calls, 0)

    def test_missing_tab_is_reopened(self):
        page = FakePage("about:blank")
        context = FakeContext([], page)
        result = GUARD.ensure_line_tab(context, "bot")
        self.assertEqual(result.status, "TAB_REOPENED")
        self.assertEqual(context.new_page_calls, 1)
        self.assertFalse(page.closed)

    def test_redirect_to_login_is_the_only_alertable_state(self):
        page = FakePage("about:blank", goto_url="https://access.line.me/oauth2/login")
        context = FakeContext([], page)
        result = GUARD.ensure_line_tab(context, "bot")
        self.assertEqual(result.status, "LOGIN_REQUIRED")
        self.assertEqual(result.detail, "redirected_to_login")
        self.assertFalse(page.closed)

    def test_api_unauthorized_is_login_required(self):
        page = FakePage("https://chat.line.biz/bot", api_status=401, valid_json=False)
        context = FakeContext([page], FakePage("about:blank"))
        result = GUARD.ensure_line_tab(context, "bot")
        self.assertEqual(result.status, "LOGIN_REQUIRED")
        self.assertEqual(context.new_page_calls, 0)


class DirectGuardTests(unittest.TestCase):
    def setUp(self):
        self.targets = mock.patch.object(GUARD, 'list_targets').start()
        self.evaluate = mock.patch.object(GUARD, 'evaluate_target').start()
        self.urlopen = mock.patch.object(GUARD.urllib.request, 'urlopen').start()
        mock.patch.object(GUARD.time, 'sleep').start()
        self.addCleanup(mock.patch.stopall)
        self.target = {'type': 'page', 'id': 'existing', 'url': 'https://chat.line.biz/bot',
                       'webSocketDebuggerUrl': 'ws://127.0.0.1:9222/devtools/page/existing'}
        self.targets.return_value = [{'type': 'page', 'url': 'https://unrelated.invalid'}, self.target]
        self.evaluate.side_effect = [{'url': self.target['url'], 'visible': False},
                                     {'status': 200, 'validJson': True}]

    def test_only_line_target_is_probed(self):
        result = GUARD.run(GUARD.DEFAULT_CDP, 'bot')
        self.assertEqual(result.status, 'LOGIN_OK')
        self.assertFalse(result.created_tab)
        self.assertEqual(result.api_status, 200)
        self.assertTrue(all(c.args[0] == self.target for c in self.evaluate.call_args_list))
        self.urlopen.assert_not_called()

    def test_probe_failure_is_not_logout_and_does_not_open(self):
        self.evaluate.side_effect = TimeoutError('SECRET')
        result = GUARD.run(GUARD.DEFAULT_CDP, 'bot')
        self.assertEqual(result.status, 'UNDETERMINED')
        self.assertNotIn('SECRET', str(result))
        self.urlopen.assert_not_called()

    def test_redirect_is_checked_using_live_url(self):
        self.evaluate.side_effect = [{'url': 'https://access.line.me/login', 'visible': False}]
        result = GUARD.run(GUARD.DEFAULT_CDP, 'bot')
        self.assertEqual(result.status, 'LOGIN_REQUIRED')
        self.assertEqual(result.detail, 'redirected_to_login')
        self.assertEqual(self.evaluate.call_count, 1)

    def test_api_401_is_login_required(self):
        self.evaluate.side_effect = [{'url': self.target['url'], 'visible': False},
                                     {'status': 401, 'validJson': False}]
        self.assertEqual(GUARD.run(GUARD.DEFAULT_CDP, 'bot').status, 'LOGIN_REQUIRED')
        self.urlopen.assert_not_called()

    def test_api_503_is_unknown_not_logout(self):
        self.evaluate.side_effect = [{'url': self.target['url'], 'visible': False},
                                     {'status': 503, 'validJson': False}]
        self.assertEqual(GUARD.run(GUARD.DEFAULT_CDP, 'bot').status, 'UNDETERMINED')
        self.urlopen.assert_not_called()

    def test_no_reopen_is_read_only_when_missing(self):
        self.targets.return_value = []
        self.assertEqual(GUARD.run(GUARD.DEFAULT_CDP, 'bot', reopen_missing=False).detail, 'line_tab_missing')
        self.urlopen.assert_not_called()

    def test_existing_login_page_prevents_duplicate(self):
        self.targets.return_value = [{'type': 'page', 'url': 'https://access.line.me/login'}]
        self.assertEqual(GUARD.run(GUARD.DEFAULT_CDP, 'bot').status, 'LOGIN_REQUIRED')
        self.urlopen.assert_not_called()

    def test_failed_discovery_never_creates_tab(self):
        self.targets.side_effect = TimeoutError()
        self.assertEqual(GUARD.run(GUARD.DEFAULT_CDP, 'bot').status, 'UNDETERMINED')
        self.urlopen.assert_not_called()

    def test_other_browser_endpoint_rejected(self):
        self.assertEqual(GUARD.run('http://localhost:9223', 'bot').detail, 'unsupported_cdp_endpoint')
        self.targets.assert_not_called()

    def test_page_count_is_bounded(self):
        self.targets.return_value = [self.target] * 20
        self.evaluate.side_effect = TimeoutError()
        self.assertEqual(GUARD.run(GUARD.DEFAULT_CDP, 'bot').status, 'UNDETERMINED')
        self.assertEqual(self.evaluate.call_count, 2)

    def test_new_successful_tab_is_kept(self):
        import io, json
        self.targets.return_value = []
        self.urlopen.return_value = io.BytesIO(json.dumps(self.target).encode())
        result = GUARD.run(GUARD.DEFAULT_CDP, 'bot')
        self.assertEqual(result.status, 'TAB_REOPENED')
        self.assertEqual(self.urlopen.call_count, 1)
        self.assertEqual(self.urlopen.call_args.args[0].method, 'PUT')

    def test_only_failed_new_tab_is_closed(self):
        import io, json
        self.targets.return_value = []
        self.urlopen.side_effect = [io.BytesIO(json.dumps({**self.target, 'id': 'new'}).encode()), io.BytesIO(b'ok')]
        self.evaluate.side_effect = TimeoutError()
        result = GUARD.run(GUARD.DEFAULT_CDP, 'bot')
        self.assertEqual(result.status, 'UNDETERMINED')
        self.assertTrue(result.created_tab)
        self.assertEqual(self.urlopen.call_args.args[0], GUARD.DEFAULT_CDP + '/json/close/new')


if __name__ == "__main__":
    unittest.main()
