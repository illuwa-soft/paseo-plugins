"""Public CLI contract: fixtures, subprocess, bytes, stdout and exit codes only."""
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / 'scripts' / 'trigger-preset'
CONFIG = '''version: 1
claude_smoke:
  passed: true
  evidence: https://example.test/smoke
roles:
  owner: [owner]
  review: [review]
presets:
  # bare: 고정값 없는 Claude. fixture 트리거 원본과 같은 값이라 no-op·되돌림·줄 제거 시험에 쓴다.
  bare:
    owner: {provider: claude, mode: bypassPermissions}
    review: {provider: claude, mode: bypassPermissions}
  opus:
    owner: {provider: claude, model: claude-opus-5-5, mode: auto}
    review: {provider: claude, model: claude-opus-5-5, mode: auto}
  mixed:
    owner: {provider: claude, model: claude-sonnet-5-5, thinkingOptionId: high, mode: bypassPermissions}
    review: {provider: claude, model: claude-opus-5-5, mode: auto}
  pinned:
    owner: {provider: claude, model: claude-sonnet-5-5, thinkingOptionId: high, mode: bypassPermissions}
    review: {provider: claude, model: claude-sonnet-5-5, thinkingOptionId: high, mode: bypassPermissions}
'''


def trigger(name, newline=b'\n'):
    return (f'''# preserved header
name: {name}
on:
  github.issues:
    filters:
      repo: illuwa-soft/paseo-hub
run:
  target:
    daemon: macmini
  agent:
    provider: claude
    mode: bypassPermissions
  prompt: |
    agent:
      provider: this is only prompt text
    한국어 # 그대로
''').encode().replace(b'\n', newline)


def shipped_roles():
    lists = re.findall(r'^  (owner|review): \[([^]]*)\]', (ROOT / 'trigger-presets.yml').read_text(), flags=re.M)
    return {role: re.findall(r'[\w-]+', names) for role, names in lists}


class TriggerPresetTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.config = self.base / 'trigger-presets.yml'
        self.config.write_text(CONFIG)
        self.source = self.base / 'export'
        self.triggers = self.source
        self.triggers.mkdir(parents=True)
        for name in ('owner', 'review', 'unmanaged'):
            (self.triggers / (name + '.yml')).write_bytes(trigger(name))
        (self.source / 'other.bin').write_bytes(b'\x00\xffuntouched')
        self.out = self.base / 'out'

    def run_cli(self, *args, code=0, source=None):
        r = subprocess.run([sys.executable, str(CLI), '--presets', str(self.config),
                            *args, '--from', str(source or self.source)], capture_output=True)
        self.assertEqual(r.returncode, code, r.stdout.decode() + r.stderr.decode())
        return r.stdout.decode() + r.stderr.decode()

    def snapshot(self, root):
        return {str(p.relative_to(root)): (p.read_bytes() if p.is_file() else None,
                                          p.stat().st_mtime_ns)
                for p in [root, *sorted(root.rglob('*'))]}

    def contents(self, root):
        return {str(p.relative_to(root)): p.read_bytes() for p in root.rglob('*') if p.is_file()}

    def apply(self, preset='opus', code=0, **kwargs):
        return self.run_cli('apply', preset, '--out', str(self.out), code=code, **kwargs)

    def invalid(self, cause):
        before = self.snapshot(self.source)
        output = self.apply(code=2)
        self.assertIn(cause, output)
        self.assertFalse(self.out.exists())
        self.assertEqual(before, self.snapshot(self.source))

    def test_opus_preserves_every_other_byte_and_source_mtime(self):
        before = self.snapshot(self.source)
        output = self.apply()
        expected = self.contents(self.source)
        for name in ('owner', 'review'):
            key = name + '.yml'
            expected[key] = expected[key].replace(b'    provider: claude\n    mode: bypassPermissions\n',
                b'    provider: claude\n    model: claude-opus-5-5\n    mode: auto\n')
            self.assertIn(key, output)
        self.assertIn('+    model: claude-opus-5-5', output)
        self.assertEqual(expected, self.contents(self.out))
        self.assertEqual(before, self.snapshot(self.source))

    def test_determinism_noop_check_and_model_removal(self):
        self.apply()
        first = self.contents(self.out)
        second = self.base / 'second'
        self.run_cli('apply', 'opus', '--out', str(second))
        self.assertEqual(first, self.contents(second))
        nonexistent = self.base / 'noop'
        self.assertIn('no-op', self.run_cli('apply', 'opus', '--out', str(nonexistent), source=second))
        self.assertFalse(nonexistent.exists())
        before = self.snapshot(second)
        self.run_cli('apply', 'opus', '--check', source=second)
        self.run_cli('apply', 'bare', '--check', code=1, source=second)
        self.assertEqual(before, self.snapshot(second))
        self.run_cli('apply', 'bare', '--out', str(self.base / 'bare'), source=second)
        self.assertEqual(self.contents(self.source), self.contents(self.base / 'bare'))

    def test_mixed_status_and_unmanaged(self):
        self.apply('mixed')
        output = self.run_cli('status', source=self.out)
        for value in ('owner', 'review', 'bypassPermissions', 'claude', 'claude-opus-5-5', 'high', 'mixed', '관리 밖', 'unmanaged'):
            self.assertIn(value, output)
        self.assertEqual((self.triggers / 'unmanaged.yml').read_bytes(),
                         (self.out / 'unmanaged.yml').read_bytes())
        p = self.out / 'owner.yml'
        p.write_bytes(p.read_bytes().replace(b'provider: claude', b'provider: "claude"'))
        self.assertIn('mixed', self.run_cli('status', source=self.out))
        p.write_bytes(p.read_bytes().replace(b'model: claude-sonnet-5-5', b'model: custom'))
        self.assertIn('일치 프리셋 없음', self.run_cli('status', source=self.out))

    def test_pinned_preset_pins_model_for_both_roles(self):
        # pinned 프리셋은 implement·code-review 모두 claude-sonnet-5-5, thinking high로 고정한다.
        # 값이 없는 프리셋으로 바꾸면 model·thinkingOptionId 줄이 빠지고, 원본과 같은 바이트가 된다.
        self.apply('pinned')
        for name in ('owner.yml', 'review.yml'):
            self.assertIn(b'    provider: claude\n    model: claude-sonnet-5-5\n    thinkingOptionId: high\n'
                          b'    mode: bypassPermissions\n',
                          (self.out / name).read_bytes())
        self.assertIn('일치 프리셋: pinned\n', self.run_cli('status', source=self.out))
        opus = self.base / 'opus'
        self.run_cli('apply', 'opus', '--out', str(opus))
        again = self.base / 'pinned-from-opus'
        self.run_cli('apply', 'pinned', '--out', str(again), source=opus)
        self.assertEqual(self.contents(self.out), self.contents(again))
        back = self.base / 'bare-again'
        self.run_cli('apply', 'bare', '--out', str(back), source=again)
        self.assertEqual(self.contents(self.source), self.contents(back))

    def test_mixed_pins_implement_model_and_pinned_to_mixed_changes_review_only(self):
        # mixed는 implement에 model·thinkingOptionId 줄을 더하고(2→4), review는 Opus로 바꾼다.
        # pinned에서 mixed로 바꾸면 implement는 그대로이고 review만 바뀐다.
        self.apply('mixed')
        expected = self.contents(self.source)
        expected['owner.yml'] = expected['owner.yml'].replace(b'    provider: claude\n    mode: bypassPermissions\n',
            b'    provider: claude\n    model: claude-sonnet-5-5\n    thinkingOptionId: high\n    mode: bypassPermissions\n')
        expected['review.yml'] = expected['review.yml'].replace(b'    provider: claude\n    mode: bypassPermissions\n',
            b'    provider: claude\n    model: claude-opus-5-5\n    mode: auto\n')
        self.assertEqual(expected, self.contents(self.out))
        pinned = self.base / 'pinned'
        self.run_cli('apply', 'pinned', '--out', str(pinned))
        normal = self.base / 'mixed-from-pinned'
        self.run_cli('apply', 'mixed', '--out', str(normal), source=pinned)
        self.assertEqual(self.contents(self.out), self.contents(normal))
        self.assertEqual(self.contents(pinned)['owner.yml'], self.contents(normal)['owner.yml'])

    def test_shipped_presets(self):
        # paseo-host#406에서 Codex 프리셋을 지웠고, #290에서 codex 자리를 glm이 대신한다.
        shipped = (ROOT / 'trigger-presets.yml').read_text()
        sonnet = '{provider: claude, model: claude-sonnet-5-5, mode: bypassPermissions}'
        opus = '{provider: claude, model: claude-opus-5-5, mode: bypassPermissions}'
        haiku = '{provider: glm-hub, model: haiku, thinkingOptionId: medium, mode: bypassPermissions}'
        glm = '{provider: glm-hub, model: opus, thinkingOptionId: medium, mode: bypassPermissions}'
        glm_top = '{provider: glm-hub, model: opus, mode: bypassPermissions}'
        presets = re.sub(r'^ *#.*\n', '', shipped.split('presets:\n', 1)[1], flags=re.M)
        self.assertEqual(presets, ''.join(f'  {name}:\n    owner: {owner}\n    review: {review}\n' for name, owner, review in
                                          (('claude', sonnet, opus), ('glm', haiku, glm), ('normal', haiku, glm_top))))
        self.assertNotIn('codex', shipped)

    def test_shipped_presets_round_trip_to_original_bytes(self):
        config = ROOT / 'trigger-presets.yml'
        roles = shipped_roles()
        source = self.base / 'shipped'
        source.mkdir()

        def run(*args, code=0):
            result = subprocess.run([sys.executable, str(CLI), '--presets', str(config), *args], capture_output=True, text=True)
            self.assertEqual(result.returncode, code, result.stderr)
            return result.stdout

        plain = b'    provider: claude\n    mode: bypassPermissions\n'
        sonnet = b'    provider: claude\n    model: claude-sonnet-5-5\n    mode: bypassPermissions\n'
        opus = b'    provider: claude\n    model: claude-opus-5-5\n    mode: bypassPermissions\n'
        haiku = b'    provider: glm-hub\n    model: haiku\n    thinkingOptionId: medium\n    mode: bypassPermissions\n'
        glm = b'    provider: glm-hub\n    model: opus\n    thinkingOptionId: medium\n    mode: bypassPermissions\n'
        glm_top = b'    provider: glm-hub\n    model: opus\n    mode: bypassPermissions\n'
        agents = {'claude': (sonnet, opus), 'glm': (haiku, glm), 'normal': (haiku, glm_top)}
        names = roles['owner'] + roles['review']

        def expected(preset):
            owner, review = agents[preset]
            result = {name + '.yml': trigger(name).replace(plain, owner if name in roles['owner'] else review)
                      for name in names}
            result['smoke-hub.yml'] = trigger('smoke-hub')
            return result

        for key, value in expected('claude').items():
            (source / key).write_bytes(value)
        for start, middle in (('claude', 'glm'), ('claude', 'normal'), ('glm', 'normal'),
                              ('glm', 'claude'), ('normal', 'claude'), ('normal', 'glm')):
            with self.subTest(start=start, middle=middle):
                first = self.base / f'{start}-{middle}-start'
                there, back = self.base / f'{start}-{middle}-there', self.base / f'{start}-{middle}-back'
                if start == 'claude':
                    first = source
                else:
                    run('apply', start, '--from', str(source), '--out', str(first))
                run('apply', middle, '--from', str(first), '--out', str(there))
                self.assertEqual(self.contents(there), expected(middle))
                self.assertIn(f'일치 프리셋: {middle}\n', run('status', '--from', str(there)))
                run('apply', start, '--from', str(there), '--out', str(back))
                self.assertEqual(self.contents(back), expected(start))

    def test_glm_is_not_blocked_by_the_claude_smoke_gate(self):
        glm = '{provider: glm-hub, model: opus, mode: bypassPermissions}'
        self.config.write_text(CONFIG.replace('passed: true', 'passed: false')
                               + f'  glm:\n    owner: {glm}\n    review: {glm}\n')
        self.apply('glm')

    def test_missing_and_duplicate_whitelist(self):
        (self.triggers / 'review.yml').unlink()
        self.invalid('review')
        (self.triggers / 'review.yml').write_bytes(trigger('review'))
        self.config.write_text(CONFIG.replace('review: [review]', 'review: [review, owner]'))
        self.invalid('owner')

    def test_agent_structure_errors_are_atomic(self):
        p = self.triggers / 'review.yml'
        original = p.read_bytes()
        for bad in (b'  agent: {}', b'  agent: &alias', b'  wrong:'):
            with self.subTest(bad=bad):
                p.write_bytes(original.replace(b'  agent:', bad))
                self.invalid('agent')
        for key in ('provider', 'model', 'mode'):
            with self.subTest(key=key):
                p.write_bytes(original.replace(b'    provider: claude',
                    ('    ' + key + ': x\n    ' + key + ': y').encode()))
                self.invalid('중복')
        p.write_bytes(original.replace(b'  target:', b'  agent:\n    provider: claude\n  target:'))
        self.invalid('중복')

    def test_gate_closed(self):
        for text in (CONFIG.replace('passed: true', 'passed: false'),
                     CONFIG.replace('https://example.test/smoke', 'null'),
                     CONFIG.replace('https://example.test/smoke', '""')):
            self.config.write_text(text)
            self.invalid('claude_smoke')
            # 게이트가 닫히면 Claude를 쓰는 프리셋은 적용하지 않는다. 이 fixture의 프리셋은 모두 Claude다.
            self.assertIn('claude_smoke', self.run_cli('apply', 'bare', '--check', code=2))

    def test_claude_bypass_permissions_is_allowed(self):
        self.config.write_text(CONFIG.replace('review: {provider: claude, model: claude-opus-5-5, mode: auto}\n  mixed',
                                              'review: {provider: claude, model: claude-opus-5-5, mode: bypassPermissions}\n  mixed'))
        self.apply('opus')
        self.assertIn(b'    provider: claude\n    model: claude-opus-5-5\n    mode: bypassPermissions\n',
                      (self.out / 'review.yml').read_bytes())

    def test_invalid_config(self):
        cases = [
            ('provider: claude', 'provider: claude-code-review', 'claude-code-review'),
            ('provider: claude, mode: bypassPermissions', 'provider: claude, mode: plan', '조합'),
            ('provider: claude, model: claude-opus-5-5, mode: auto',
             'provider: claude, model: claude-opus-5-5, mode: full-access', '조합'),
            ('provider: claude, mode: bypassPermissions', 'provider: codex, mode: full-access', '조합'),
            ('provider: claude, mode: bypassPermissions', 'provider: glm-hub, mode: auto', '조합'),
            ('provider: claude, mode: bypassPermissions', 'provider: glm-implement, mode: bypassPermissions', '조합'),
            ('version: 1', 'version: 1\nunknown: true', 'unknown'),
            ('owner: {provider: claude, mode: bypassPermissions}', 'owner: {provider: claude, mode: bypassPermissions, typo: x}', 'typo'),
            ('    review: {provider: claude, mode: bypassPermissions}\n', '', 'review'),
            ('version: 1', 'version: 1\nversion: 1', '중복'),
            ('mode: bypassPermissions}', 'mode: bypassPermissions, mode: bypassPermissions}', '중복'),
            ('version: 1', 'version: true', 'version'),
        ]
        for old, new, cause in cases:
            with self.subTest(new=new):
                self.config.write_text(CONFIG.replace(old, new))
                self.invalid(cause)
        self.config.write_text(CONFIG)
        self.assertIn('없는', self.apply('absent', code=2))

    def test_existing_output_even_noop_and_invalid_cli(self):
        self.out.mkdir()
        self.assertIn('존재', self.apply('bare', code=2))
        self.run_cli('apply', 'bare', code=2)
        self.run_cli('apply', 'bare', '--out', str(self.out), '--check', code=2)
        self.assertEqual([], list(self.out.iterdir()))

    def test_crlf_and_comments_outside_managed_fields(self):
        for name in ('owner', 'review'):
            p = self.triggers / (name + '.yml')
            p.write_bytes(trigger(name, b'\r\n').replace(b'    mode:', b'    # keep this\r\n    mode:'))
        before = self.contents(self.source)
        self.apply()
        for name in ('owner', 'review'):
            key = name + '.yml'
            expected = before[key].replace(b'    provider: claude\r\n',
                b'    provider: claude\r\n    model: claude-opus-5-5\r\n').replace(b'mode: bypassPermissions', b'mode: auto')
            self.assertEqual(expected, self.contents(self.out)[key])

    def test_symlinks_and_nested_output_fail_closed(self):
        (self.source / 'link').symlink_to(self.config)
        self.invalid('symlink')
        (self.source / 'link').unlink()
        self.run_cli('apply', 'opus', '--out', str(self.source / 'child'), code=2)
        self.assertFalse((self.source / 'child').exists())

    def test_reordered_fields_and_no_final_newline(self):
        old = b'    provider: claude\n    mode: bypassPermissions\n'
        for name in ('owner', 'review'):
            p = self.triggers / (name + '.yml')
            p.write_bytes(trigger(name).replace(old,
                b'    mode: bypassPermissions\n    model: previous\n    provider: claude\n').rstrip(b'\n'))
        self.apply()
        for name in ('owner', 'review'):
            result = (self.out / (name + '.yml')).read_bytes()
            expected = trigger(name).replace(old,
                b'    provider: claude\n    model: claude-opus-5-5\n    mode: auto\n').rstrip(b'\n')
            self.assertEqual(expected, result)

    def test_unmanaged_is_opaque_and_output_names_sorted(self):
        p = self.triggers / 'unmanaged.yml'
        p.write_bytes(b'not YAML: \xff\x00')
        output = self.apply()
        self.assertEqual(p.read_bytes(), (self.out / p.name).read_bytes())
        self.assertLess(output.index('--- owner.yml'), output.index('--- review.yml'))
        self.assertIn('관리 밖: unmanaged', self.run_cli('status', source=self.out))

    def test_other_config_shapes_and_bad_agent_values(self):
        cases = [
            CONFIG.replace('owner: [owner]', 'owner: [owner, owner]'),
            CONFIG.replace('owner: [owner]', 'owner: [../owner]'),
            CONFIG.replace('owner: [owner]', 'owner: []'),
            CONFIG.replace('passed: true', 'passed: yes'),
            CONFIG.replace('  evidence: https://example.test/smoke\n', ''),
            CONFIG.replace('presets:', 'presets: &anchor'),
            CONFIG.replace('provider: claude, mode:', 'provider: claude, extra: x, mode:'),
        ]
        for config in cases:
            with self.subTest(config=config):
                self.config.write_text(config)
                self.apply(code=2)
                self.assertFalse(self.out.exists())
        self.config.write_text(CONFIG)
        p = self.triggers / 'review.yml'
        for replacement in (b'provider: null', b'provider: true', b'provider: *alias',
                            b'provider: claude\n    unknown: x'):
            with self.subTest(replacement=replacement):
                p.write_bytes(trigger('review').replace(b'provider: claude', replacement))
                self.apply(code=2)
                self.assertFalse(self.out.exists())

    def test_shipped_config_has_open_gate(self):
        self.config.write_bytes((ROOT / 'trigger-presets.yml').read_bytes())
        names = sum(shipped_roles().values(), [])
        for name in names:
            (self.triggers / (name + '.yml')).write_bytes(trigger(name))
        output = self.run_cli('apply', 'claude', '--check', code=1)
        self.assertNotIn('claude_smoke', output)



class EnabledOnlyTest(unittest.TestCase):
    """Only enabled triggers are shown and rewritten; a disabled one is left byte-for-byte."""

    run_cli = TriggerPresetTest.run_cli
    apply = TriggerPresetTest.apply
    setUp = TriggerPresetTest.setUp

    def disable(self, name):
        path = self.triggers / (name + '.yml')
        path.write_bytes(trigger(name).replace(f'name: {name}\n'.encode(), f'name: {name}\nenabled: false\n'.encode()))
        return path.read_bytes()

    def test_disabled_trigger_is_not_shown_and_never_rewritten(self):
        disabled = self.disable('review')
        status = self.run_cli('status')
        self.assertIn('owner owner:', status)
        self.assertNotIn('review', status)
        self.apply('opus')
        self.assertEqual((self.out / 'review.yml').read_bytes(), disabled)
        self.assertIn(b'model: claude-opus-5-5', (self.out / 'owner.yml').read_bytes())
        self.assertIn('일치 프리셋: opus', self.run_cli('status', source=self.out))

    def test_explicit_enabled_true_is_managed(self):
        (self.triggers / 'owner.yml').write_bytes(trigger('owner').replace(b'name: owner\n', b'name: owner\nenabled: true\n'))
        self.assertIn('owner owner:', self.run_cli('status'))

    def test_disabled_unmanaged_trigger_is_not_shown(self):
        self.disable('unmanaged')
        self.assertNotIn('unmanaged', self.run_cli('status'))

    def test_enabled_must_be_a_boolean(self):
        (self.triggers / 'owner.yml').write_bytes(trigger('owner').replace(b'name: owner\n', b'name: owner\nenabled: yes\n'))
        self.assertIn('enabled', self.run_cli('status', code=2))


if __name__ == '__main__':
    unittest.main()
