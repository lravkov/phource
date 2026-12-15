#!/usr/bin/env python3
"""
Tests for scripts/generate-log.py against a real fixture git repository.

Fixture history (fixed dates):
  c1 (main):    add a.py (5 lines), del.py (1 line), bin.dat (binary)
  c2 (main):    a.py +2 lines                      -> loc 7
  c3 (feature): a.py +1 line (loc 8), add feat.py (1 line)
  c4 (main):    rename a.py -> b.py (+1 line, loc 8), delete del.py
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GENERATOR = os.path.join(REPO_ROOT, 'scripts', 'generate-log.py')


def run(cmd, cwd, env_extra=None, check=True):
    env = dict(os.environ)
    env.update(env_extra or {})
    result = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, env=env)
    if check and result.returncode != 0:
        raise AssertionError(f'{cmd} failed ({result.returncode}):\n{result.stderr}')
    return result


class GenerateLogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.repo = tempfile.mkdtemp(prefix='phource-fixture-')
        cls.addClassCleanup(shutil.rmtree, cls.repo, True)

        def git(*args, env=None):
            return run(['git', *args], cls.repo, env)

        def commit(msg, date):
            env = {'GIT_AUTHOR_DATE': date, 'GIT_COMMITTER_DATE': date}
            git('add', '-A')
            git('commit', '-qm', msg, env=env)

        git('init', '-q', '-b', 'main')
        git('config', 'user.email', 't@t.t')
        git('config', 'user.name', 'Tester')

        with open(os.path.join(cls.repo, 'a.py'), 'w') as f:
            f.write('l1\nl2\nl3\nl4\nl5\n')
        with open(os.path.join(cls.repo, 'del.py'), 'w') as f:
            f.write('x\n')
        with open(os.path.join(cls.repo, 'bin.dat'), 'wb') as f:
            f.write(b'\x00\x01\x02\x03')
        commit('c1', '2024-01-01T10:00:00')

        with open(os.path.join(cls.repo, 'a.py'), 'a') as f:
            f.write('l6\nl7\n')
        commit('c2', '2024-01-02T10:00:00')

        git('checkout', '-qb', 'feature')
        with open(os.path.join(cls.repo, 'a.py'), 'a') as f:
            f.write('l8\n')
        with open(os.path.join(cls.repo, 'feat.py'), 'w') as f:
            f.write('new\n')
        commit('c3-feature', '2024-01-03T10:00:00')

        git('checkout', '-q', 'main')
        git('mv', 'a.py', 'b.py')
        with open(os.path.join(cls.repo, 'b.py'), 'a') as f:
            f.write('l9\n')
        git('rm', '-q', 'del.py')
        commit('c4-rename-delete', '2024-01-04T10:00:00')

    def generate(self, *extra_args):
        result = run([sys.executable, GENERATOR, self.repo, *extra_args],
                     self.repo, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = []
        for line in result.stdout.splitlines():
            if not line.strip():
                continue
            parts = line.split('|')
            rows.append({
                'timestamp': int(parts[0]), 'username': parts[1],
                'action': parts[2], 'filepath': parts[3],
                'loc': int(parts[4]), 'count': int(parts[5]),
                'colour': parts[6], 'branch': parts[7],
            })
        return rows

    def test_add_modify_delete_and_locs(self):
        rows = self.generate('--branch', 'main')
        by_path = {}
        for r in rows:
            by_path.setdefault(r['filepath'], []).append(r)

        a_hist = [(r['action'], r['loc'], r['count']) for r in by_path.get('a.py', [])]
        self.assertEqual(a_hist, [('A', 5, 1), ('M', 7, 2)])
        del_hist = [(r['action'], r['loc']) for r in by_path.get('del.py', [])]
        self.assertEqual(del_hist, [('A', 1), ('D', 0)])

    def test_rename_carries_loc_and_count(self):
        rows = self.generate('--branch', 'main')
        b_rows = [r for r in rows if r['filepath'] == 'b.py']
        # Rename must be a single M on the new path (loc 8 = 7 + 1 added,
        # count 3 carried over), not a D a.py / A b.py pair.
        self.assertEqual([(r['action'], r['loc'], r['count']) for r in b_rows],
                         [('M', 8, 3)])
        self.assertFalse(any(r['filepath'] == 'a.py' and r['action'] == 'D'
                             for r in rows))

    def test_binary_files_emit_nothing(self):
        rows = self.generate('--branch', 'main')
        self.assertFalse(any(r['filepath'] == 'bin.dat' for r in rows))

    def test_pr_diff_only_feature_commits_seeded(self):
        rows = self.generate('--branch', 'feature', '--base', 'main')
        # Only the feature commit (2024-01-03) may appear.
        self.assertTrue(rows)
        self.assertTrue(all(r['timestamp'] == 1704301200 for r in rows))
        self.assertTrue(all(r['branch'] == 'feature' for r in rows))
        a_rows = [r for r in rows if r['filepath'] == 'a.py']
        # Seeded from parent commit: M with true loc 8, not A with delta 1.
        self.assertEqual([(r['action'], r['loc']) for r in a_rows], [('M', 8)])
        feat_rows = [r for r in rows if r['filepath'] == 'feat.py']
        self.assertEqual([(r['action'], r['loc']) for r in feat_rows], [('A', 1)])

    def test_exclude_pattern(self):
        rows = self.generate('--branch', 'main', '--exclude', 'del.py')
        self.assertFalse(any(r['filepath'] == 'del.py' for r in rows))


if __name__ == '__main__':
    unittest.main()
