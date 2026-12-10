"""Public CLI contract for `trigger-preset sessions`: a fake paseo serves fixed JSON."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from test_trigger_preset import CLI, CONFIG

FAKE_PASEO = '''import json, sys
from pathlib import Path
here = Path(__file__).parent
with open(here / 'calls.log', 'a') as log:
    log.write(json.dumps(sys.argv[1:]) + '\\n')
fixture = json.loads((here / 'fixture.json').read_text())
if sys.argv[1:] == ['agent', 'ls', '-a', '--global', '--json']:
    if fixture.get('ls_fail'):
        print('daemon unreachable', file=sys.stderr)
        sys.exit(1)
    print(fixture['ls'] if isinstance(fixture['ls'], str) else json.dumps(fixture['ls']))
elif sys.argv[1:3] == ['agent', 'inspect'] and sys.argv[4:] == ['--json']:
    record = fixture['inspect'].get(sys.argv[3])
    if record is None:
        print(json.dumps({'error': {'code': 'AGENT_NOT_FOUND'}}))
        sys.exit(1)
    print(record if isinstance(record, str) else json.dumps(record))
else:
    sys.exit(64)
'''

OWNER = {'software-factory.kind': 'ticket', 'software-factory.issue-state': 'implementing'}


def agent(agent_id, provider, model, status='running', archived=False, pending=(), labels=None, created='2026-12-01T01:00:00Z'):
    labels = dict(OWNER if labels is None else labels)
    labels.setdefault('software-factory.target', 'illuwa-soft/paseo-hub#' + agent_id[:2])
    listed = {'id': agent_id, 'provider': provider + '/' + model, 'status': status, 'labels': labels}
    inspected = {'Id': agent_id, 'Provider': provider, 'Model': model, 'Status': status, 'Archived': archived,
                 'CreatedAt': created, 'PendingPermissions': [{'id': p, 'tool': t} for p, t in pending]}
    return listed, inspected


class SessionsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.config = self.base / 'trigger-presets.yml'
        self.config.write_text(CONFIG)
        self.fake = self.base / 'paseo'
        self.fake.write_text('#!' + sys.executable + '\n' + FAKE_PASEO)
        self.fake.chmod(0o755)
        self.agents = [
            # Live owners on the previous provider/model: the only rows that should appear.
            agent('aa-old-running', 'opencode-implement', 'gpt-6.2-astra'),
            agent('bb-old-waiting', 'opencode-implement', 'gpt-6.2-astra', status='idle',
                  pending=[('permission-call_q1', 'question')],
                  labels={'software-factory.kind': 'review', 'software-factory.pr-state': 'waiting-human'}),
            agent('cc-old-model', 'claude', 'claude-sonnet-5-5', pending=[('permission-q2', 'AskUserQuestion')]),
            # Same as the current preset.
            agent('dd-current', 'claude', 'claude-opus-5-5'),
            # Not an owner session: review trigger / Factory sessions carry no issue-state or pr-state.
            agent('ee-review', 'opencode-implement', 'gpt-6.2-astra', labels={'software-factory.kind': 'review'}),
            agent('ff-factory', 'claude-implement', 'claude-opus-5-5', labels={'software-factory.kind': 'ticket'}),
            agent('gg-unlabeled', 'opencode-implement', 'gpt-6.2-astra', labels={}),
            # Finished: idle without a question, archived, or idle with only a non-question permission.
            agent('hh-idle', 'opencode-implement', 'gpt-6.2-astra', status='idle'),
            agent('ii-archived', 'opencode-implement', 'gpt-6.2-astra', archived=True,
                  pending=[('permission-call_q3', 'question')]),
            agent('jj-idle-tool', 'opencode-implement', 'gpt-6.2-astra', status='idle', pending=[('permission-x', 'Bash')]),
            agent('kk-closed', 'opencode-implement', 'gpt-6.2-astra', status='closed'),
        ]
        self.agents[4][0]['labels'].pop('software-factory.target')  # ee: no target either
        self.write_fixture()

    def write_fixture(self, **overrides):
        fixture = {'ls': [a[0] for a in self.agents], 'inspect': {a[1]['Id']: a[1] for a in self.agents}}
        fixture.update(overrides)
        (self.base / 'fixture.json').write_text(json.dumps(fixture))

    def run_cli(self, preset='opus', code=0):
        r = subprocess.run([sys.executable, str(CLI), '--presets', str(self.config), 'sessions', preset,
                            '--paseo', str(self.fake)], capture_output=True)
        self.assertEqual(r.returncode, code, r.stdout.decode() + r.stderr.decode())
        return r.stdout.decode(), r.stderr.decode()

    def calls(self):
        return [json.loads(line) for line in (self.base / 'calls.log').read_text().splitlines()]

    def test_lists_only_live_owner_sessions_on_previous_provider_or_model(self):
        out, _ = self.run_cli()
        rows = [line for line in out.splitlines() if line.startswith(('aa-', 'bb-', 'cc-', 'dd-', 'ee-', 'ff-',
                                                                         'gg-', 'hh-', 'ii-', 'jj-', 'kk-'))]
        # Every row carries the full agent ID, kind·target labels, provider/model, status and question state.
        self.assertEqual([
            'aa-old-running kind=ticket target=illuwa-soft/paseo-hub#aa provider=opencode-implement model=gpt-6.2-astra '
            'status=running 미답변 질문=없음',
            'bb-old-waiting kind=review target=illuwa-soft/paseo-hub#bb provider=opencode-implement model=gpt-6.2-astra '
            'status=idle 미답변 질문=있음(permission-call_q1)',
            'cc-old-model kind=ticket target=illuwa-soft/paseo-hub#cc provider=claude model=claude-sonnet-5-5 '
            'status=running 미답변 질문=있음(permission-q2)',
        ], rows)
        self.assertIn('3건', out)

    def test_preset_without_model_compares_provider_only(self):
        out, _ = self.run_cli('bare')
        listed = {line.split()[0] for line in out.splitlines() if line[:3] in ('aa-', 'bb-', 'cc-', 'dd-')}
        self.assertEqual({'aa-old-running', 'bb-old-waiting'}, listed)

    def test_pr_owner_sessions_compare_against_review_role(self):
        # #171: code-review(PR 담당, pr-state) sits in the review role; implement(issue-state) in owner.
        # mixed는 owner=sonnet, review=opus다. pr-state 세션은 owner 값과 같아도(ll) review 값과 다르면 나오고,
        # review 값과 같으면(mm) owner 값과 달라도 빠진다.
        pr = {'software-factory.kind': 'review', 'software-factory.pr-state': 'reviewing'}
        self.agents += [agent('ll-pr-owner-value', 'claude', 'claude-sonnet-5-5', labels=pr),
                        agent('mm-pr-review-value', 'claude', 'claude-opus-5-5', labels=pr)]
        self.write_fixture()
        out, _ = self.run_cli('mixed')
        listed = {line.split()[0] for line in out.splitlines() if line[:3] in ('aa-', 'bb-', 'cc-', 'dd-', 'll-', 'mm-')}
        self.assertEqual({'aa-old-running', 'bb-old-waiting', 'dd-current', 'll-pr-owner-value'}, listed)

    def test_pinned_preset_compares_model_too(self):
        # pinned 프리셋은 model을 고정하므로 같은 claude라도 claude-sonnet-5-5가 아니면(dd) 목록에 나온다.
        out, _ = self.run_cli('pinned')
        listed = {line.split()[0] for line in out.splitlines() if line[:3] in ('aa-', 'bb-', 'cc-', 'dd-')}
        self.assertEqual({'aa-old-running', 'bb-old-waiting', 'dd-current'}, listed)

    def test_reads_only_ls_and_inspect(self):
        self.run_cli()
        calls = self.calls()
        self.assertEqual(['agent', 'ls', '-a', '--global', '--json'], calls[0])
        self.assertTrue(all(c[:2] == ['agent', 'inspect'] and c[3:] == ['--json'] for c in calls[1:]))
        inspected = {c[2] for c in calls[1:]}
        # Only owner candidates are inspected; non-owner sessions never need a question lookup.
        self.assertFalse(inspected & {'ee-review', 'ff-factory', 'gg-unlabeled'})
        self.assertIn('kk-closed', inspected)

    def test_no_sessions_is_success(self):
        self.agents = [agent('dd-current', 'claude', 'claude-opus-5-5')]
        self.write_fixture()
        out, _ = self.run_cli()
        self.assertIn('0건', out)

    def test_list_failure_exits_2_with_cause(self):
        for fixture, cause in (({'ls_fail': True}, 'daemon unreachable'), ({'ls': 'not json'}, 'JSON'),
                               ({'ls': {'id': 'x'}}, '목록')):
            with self.subTest(fixture=fixture):
                self.write_fixture(**fixture)
                out, err = self.run_cli(code=2)
                self.assertIn('에이전트 목록 조회 실패', err)
                self.assertIn(cause, err)
                self.assertNotIn('0건', out)

    def test_question_lookup_failure_exits_2_with_cause(self):
        running = {k: v for k, v in self.agents[0][1].items() if k != 'Status'}
        bad_entry = dict(self.agents[1][1], PendingPermissions=['permission-call_q1'])
        broken = [('aa-old-running', None), ('hh-idle', 'not json'),
                  ('kk-closed', {k: v for k, v in self.agents[10][1].items() if k != 'PendingPermissions'}),
                  # A missing Status or an unreadable permission entry must not silently drop a live session.
                  ('aa-old-running', running), ('bb-old-waiting', bad_entry)]
        for agent_id, record in broken:
            with self.subTest(agent_id=agent_id):
                inspect = {a[1]['Id']: a[1] for a in self.agents}
                inspect[agent_id] = record
                self.write_fixture(inspect=inspect)
                out, err = self.run_cli(code=2)
                self.assertIn('질문 여부 조회 실패', err)
                self.assertIn(agent_id, err)
                self.assertNotIn('0건', out)

    def test_missing_paseo_and_unknown_preset_exit_2(self):
        r = subprocess.run([sys.executable, str(CLI), '--presets', str(self.config), 'sessions', 'opus',
                            '--paseo', str(self.base / 'absent')], capture_output=True)
        self.assertEqual(2, r.returncode)
        self.assertIn('에이전트 목록 조회 실패', r.stderr.decode())
        self.assertIn('없는 프리셋', self.run_cli('absent', code=2)[1])


if __name__ == '__main__':
    unittest.main()
