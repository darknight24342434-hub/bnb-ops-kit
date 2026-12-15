"""Offline transport tests; no browser, credentials or network."""
import io
import json
import pathlib
import sys
import unittest
from unittest import mock
from urllib.error import HTTPError

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'scripts'))
import line_cdp as cdp


class DiscoveryTests(unittest.TestCase):
    def test_timeout_retried_once(self):
        with mock.patch.object(cdp.urllib.request, 'urlopen', side_effect=[TimeoutError(), io.BytesIO(b'[]')]) as get, mock.patch.object(cdp.time, 'sleep'):
            self.assertEqual(cdp.list_targets('http://localhost:9222'), [])
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args.kwargs['timeout'], 3)

    def test_timeout_is_bounded(self):
        with mock.patch.object(cdp.urllib.request, 'urlopen', side_effect=TimeoutError()) as get, mock.patch.object(cdp.time, 'sleep'):
            with self.assertRaises(TimeoutError):
                cdp.list_targets('http://localhost:9222')
        self.assertEqual(get.call_count, 2)

    def test_bad_response_not_retried(self):
        for data in (b'{}', b'[1]', b'not json'):
            with self.subTest(data=data), mock.patch.object(cdp.urllib.request, 'urlopen', return_value=io.BytesIO(data)) as get:
                with self.assertRaises(ValueError):
                    cdp.list_targets('http://localhost:9222')
                self.assertEqual(get.call_count, 1)

    def test_http_403_not_retried(self):
        error = HTTPError('test', 403, 'test', {}, None)
        self.addCleanup(error.close)
        with mock.patch.object(cdp.urllib.request, 'urlopen', side_effect=error) as get:
            with self.assertRaises(HTTPError):
                cdp.list_targets('http://localhost:9222')
        self.assertEqual(get.call_count, 1)


class EvaluateTests(unittest.TestCase):
    def setUp(self):
        self.ws = mock.Mock()
        mock.patch.object(cdp.websocket, 'create_connection', return_value=self.ws).start()
        self.addCleanup(mock.patch.stopall)
        self.target = {'webSocketDebuggerUrl': 'ws://localhost:9222/devtools/page/test'}

    def test_events_ignored_result_returned_and_socket_closed(self):
        self.ws.recv.side_effect = [json.dumps({'method': 'test'}), json.dumps({'id': 1, 'result': {'result': {'value': 123}}})]
        self.assertEqual(cdp.evaluate_target(self.target, 'x => x', 123), 123)
        self.ws.close.assert_called_once()

    def test_event_stream_cannot_reset_deadline(self):
        self.ws.recv.return_value = json.dumps({'method': 'test'})
        with mock.patch.object(cdp.time, 'monotonic', side_effect=[0, 1, 2, 11]):
            with self.assertRaises(TimeoutError):
                cdp.evaluate_target(self.target, '() => true', timeout=10)
        self.ws.close.assert_called_once()
        self.assertEqual(self.ws.recv.call_count, 1)

    def test_connection_time_counts_towards_deadline(self):
        with mock.patch.object(cdp.time, 'monotonic', side_effect=[0, 11]):
            with self.assertRaises(TimeoutError):
                cdp.evaluate_target(self.target, '() => true', timeout=10)
        self.ws.send.assert_not_called()
        self.ws.close.assert_called_once_with(timeout=1)

    def test_remote_error_is_redacted(self):
        self.ws.recv.return_value = json.dumps({'id': 1, 'result': {'exceptionDetails': {'text': 'SECRET'}}})
        with self.assertRaisesRegex(RuntimeError, '^page CDP evaluation failed$'):
            cdp.evaluate_target(self.target, '() => true')
        self.ws.close.assert_called_once()

    def test_receive_failure_closes_socket(self):
        self.ws.recv.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            cdp.evaluate_target(self.target, '() => true')
        self.ws.close.assert_called_once()


if __name__ == '__main__':
    unittest.main()
