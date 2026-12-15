#!/usr/bin/env python3
"""
phource log generator.

Generates a phource log from a git repository. The phource log extends
gource's custom log format with lines-of-code (loc) and cumulative commit
count (count) per file, enabling both time-based animation (like gource)
and loc-proportional file volumes (like city-blocks).

Log format (pipe-delimited):
    timestamp|username|action|filepath|loc|count|colour_hex|branch

Where:
    timestamp  - unix timestamp of the commit
    username   - committer/author name
    action     - A (added), M (modified), D (deleted)
    filepath   - file path relative to repo root
    loc        - lines of code in the file at this commit
    count      - cumulative number of commits touching this file (including this one)

Usage:
    python3 generate-log.py <repo-path> [--output <file>] [--exclude <pattern>]

If --output is omitted, prints to stdout.
"""

import sys
import os
import subprocess
import argparse
import hashlib
import fnmatch


def colour_hash(filepath):
    """Generate a deterministic RGB hex colour from the file path/extension."""
    ext = filepath.rsplit('.', 1)[-1] if '.' in filepath else ''
    h = int(hashlib.md5(ext.encode()).hexdigest(), 16)
    r = (h >> 0) & 0xFF
    g = (h >> 8) & 0xFF
    b = (h >> 16) & 0xFF
    return f"{r:02X}{g:02X}{b:02X}"


def parse_args():
    p = argparse.ArgumentParser(description='Generate a phource log from a git repository.')
    p.add_argument('repo', help='Path to the git repository')
    p.add_argument('--output', '-o', default=None,
                   help='Output file (default: stdout)')
    p.add_argument('--exclude', '-e', action='append', default=[],
                   help='Glob pattern to exclude (e.g. "*.json"). Can be repeated.')
    p.add_argument('--author-time', action='store_true',
                   help='Use author timestamp instead of committer timestamp')
    p.add_argument('--branch', '-b', default=None,
                   help='Git branch to log (e.g. "main", "feature/foo"). '
                        'If omitted, logs all branches (HEAD).')
    p.add_argument('--base', default=None,
                   help='Base ref for PR-diff mode: log only commits in '
                        'base..<branch|HEAD> (the PR\'s own commits), with '
                        'pre-existing files seeded from their parent commit.')
    return p.parse_args()


def matches_exclusions(filepath, patterns):
    """Check if a filepath matches any exclusion glob pattern."""
    if not patterns:
        return False
    name = filepath
    for pat in patterns:
        if fnmatch.fnmatch(name, pat):
            return True
        # Also check just the basename
        basename = os.path.basename(name)
        if fnmatch.fnmatch(basename, pat):
            return True
    return False


def run_git_log(repo_path, branch=None, author_time=False, base=None):
    """
    Run git log with --numstat and rename detection (-M).

    Returns raw output string.

    Uses: git log --reverse --numstat -M --pretty=format:user:%aN%n%ct%n%H
    With --branch to limit to a specific branch (first-parent).
    The commit hash line lets branch mode seed LOC for pre-existing files.
    """
    time_format = '%at' if author_time else '%ct'
    cmd = [
        'git', 'log',
        '--reverse', '--numstat', '-M',
        '--pretty=format:user:%aN%n' + time_format + '%n%H',
    ]
    if base:
        # PR-diff mode: only commits reachable from the branch/HEAD but not
        # from base. No --first-parent: a PR branch may contain merges.
        cmd.append(f'{base}..{branch}' if branch else f'{base}..HEAD')
    elif branch:
        cmd.extend(['--first-parent', branch])
    result = subprocess.run(cmd, cwd=repo_path, capture_output=True,
                            text=True, check=True)
    return result.stdout


def expand_numstat_rename(pathspec):
    """
    Expand a --numstat -M path spec into (old_path, new_path).

    Forms seen in git numstat output:
      plain/path.py                      -> (same, same)
      old/path.py => new/path.py         -> (old/path.py, new/path.py)
      dir/{old.py => new.py}/file.py     -> (dir/old.py/file.py, dir/new.py/file.py)
    """
    if ' => ' not in pathspec:
        return pathspec, pathspec
    if '{' in pathspec and '}' in pathspec:
        pre, rest = pathspec.split('{', 1)
        mid, post = rest.split('}', 1)
        old_mid, new_mid = mid.split(' => ', 1)
        return pre + old_mid + post, pre + new_mid + post
    old_path, new_path = pathspec.split(' => ', 1)
    return old_path, new_path


def parse_numstat_log(output, exclude_patterns, seed_loc=None):
    """
    Parse the git log --numstat -M output.

    Yields tuples: (timestamp, username, action, filepath, loc, count)

    Uses a running LOC tracker per filepath to determine added/removed/modified.
    Renames (numstat -M) move the tracked loc/count to the new path.
    Binary files are tracked at loc 0 but never emitted.
    seed_loc(commit_hash, filepath) -> int, when given, supplies the LOC of a
    pre-existing file the first time it is seen (branch mode, where history
    starts mid-stream); 0 means the file did not exist before this commit.
    """
    lines = output.split('\n')
    i = 0

    # State per file
    file_locs = {}       # filepath -> current loc
    file_counts = {}     # filepath -> cumulative commit count
    seen_files = set()   # every path ever tracked (incl. deleted / binary)

    while i < len(lines):
        line = lines[i]
        i += 1

        # Look for the start of a commit entry
        if not line.startswith('user:'):
            continue

        username = line[5:]  # strip 'user:' prefix
        if i < len(lines):
            timestamp = lines[i].strip()
            i += 1
        else:
            break

        if not timestamp:
            break

        try:
            timestamp_int = int(timestamp)
        except ValueError:
            continue

        # Commit hash line (third header line)
        commit_hash = ''
        if i < len(lines) and not lines[i].startswith('user:'):
            commit_hash = lines[i].strip()
            i += 1

        # Collect numstat lines until we hit the next 'user:' or end of output
        commit_files = []
        while i < len(lines):
            numstat_line = lines[i]
            i += 1

            if numstat_line.startswith('user:'):
                # Next commit starts; back up
                i -= 1
                break

            if numstat_line.strip() == '':
                continue

            parts = numstat_line.split('\t')
            if len(parts) < 3:
                continue

            added_str, removed_str, pathspec = parts[0], parts[1], parts[2]
            old_path, filepath = expand_numstat_rename(pathspec)
            is_rename = old_path != filepath

            # Skip excluded files (judged on the new path)
            if matches_exclusions(filepath, exclude_patterns):
                continue

            # Binary files (shown as '-' for added/removed): track at 0, never emit
            if added_str == '-' or removed_str == '-':
                if is_rename and old_path in file_locs:
                    file_locs[filepath] = file_locs.pop(old_path)
                    file_counts[filepath] = file_counts.pop(old_path, 0)
                else:
                    file_locs.setdefault(filepath, 0)
                seen_files.add(filepath)
                continue

            try:
                added = int(added_str)
                removed = int(removed_str)
            except ValueError:
                continue

            is_new = filepath not in seen_files

            # Rename: carry state from the old path to the new path
            if is_rename and old_path in seen_files:
                file_locs[filepath] = file_locs.pop(old_path, 0)
                file_counts[filepath] = file_counts.pop(old_path, 0)
                is_new = False

            # First sight of a pre-existing file (branch mode): seed its
            # pre-commit LOC so action/loc are correct, not delta-only.
            if is_new and seed_loc is not None and commit_hash:
                seed = seed_loc(commit_hash, filepath)
                if seed > 0:
                    file_locs[filepath] = seed

            prev_loc = file_locs.get(filepath, 0)
            new_loc = prev_loc + added - removed

            # Determine action
            if is_new and prev_loc == 0 and new_loc > 0:
                action = 'A'
            elif new_loc <= 0:
                if is_new:
                    # Brand-new file that nets to <= 0 in its first commit:
                    # nothing real to emit (e.g. empty file add).
                    seen_files.add(filepath)
                    file_locs[filepath] = 0
                    continue
                action = 'D'
                new_loc = 0
            else:
                action = 'M'

            # Update state
            seen_files.add(filepath)
            file_locs[filepath] = new_loc
            file_counts[filepath] = file_counts.get(filepath, 0) + 1

            commit_files.append((timestamp_int, username, action, filepath,
                                  new_loc, file_counts[filepath]))

        # Output files for this commit
        for entry in commit_files:
            yield entry


def main():
    args = parse_args()

    repo_path = os.path.abspath(args.repo)

    if not os.path.isdir(os.path.join(repo_path, '.git')):
        print(f"Error: {repo_path} is not a git repository", file=sys.stderr)
        sys.exit(1)

    # Load exclusion patterns from .stat_exclude in repo if not provided via CLI
    exclude_file = os.path.join(repo_path, '.stat_exclude')
    if os.path.isfile(exclude_file) and not args.exclude:
        with open(exclude_file) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith('#'):
                    args.exclude.append(line)

    # Determine branch name for output
    branch_name = args.branch
    if branch_name is None:
        # Get current branch name from git
        try:
            result = subprocess.run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'],
                                    cwd=repo_path, capture_output=True, text=True, check=True)
            branch_name = result.stdout.strip() or 'main'
        except (subprocess.CalledProcessError, FileNotFoundError):
            branch_name = 'main'
    
    output_handle = None
    if args.output:
        output_handle = open(args.output, 'w')

    count = 0
    try:
        # Branch mode starts mid-history: seed first-seen files from their
        # parent commit so pre-existing files report M with true loc.
        seed_loc = None
        if args.branch or args.base:
            def seed_loc(commit_hash, filepath):
                try:
                    out = subprocess.run(
                        ['git', 'show', f'{commit_hash}^:{filepath}'],
                        cwd=repo_path, capture_output=True, check=True)
                    return out.stdout.count(b'\n')
                except (subprocess.CalledProcessError, FileNotFoundError):
                    return 0
        raw = run_git_log(repo_path, branch_name if args.branch else None, args.author_time, base=args.base)
        for timestamp, username, action, filepath, loc, file_count in \
                parse_numstat_log(raw, args.exclude, seed_loc):
            colour = colour_hash(filepath)
            line = f"{timestamp}|{username}|{action}|{filepath}|{loc}|{file_count}|{colour}|{branch_name}"
            if output_handle:
                output_handle.write(line + '\n')
            else:
                print(line)
            count += 1
    finally:
        if output_handle:
            output_handle.close()

    print(f"\nGenerated {count} log entries", file=sys.stderr)


if __name__ == '__main__':
    main()
