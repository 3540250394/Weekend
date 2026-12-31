"""Shared local entry for the Yipai HyperFrames/PixiJS capability."""
import argparse
import json
import os
from pathlib import Path
import subprocess

PROJECT = Path(__file__).resolve().parents[1] / '动画' / 'visual-engine'
COMMANDS = ('design', 'jianying', 'chatcut', 'timeline', 'lint', 'check')


def design():
    return {'project': str(PROJECT), 'entry': str(PROJECT / 'index.html'),
            'engine': (PROJECT / 'ENGINE.md').read_text(encoding='utf8'),
            'spec': (PROJECT / 'SPEC.md').read_text(encoding='utf8')}


def run(command):
    if command == 'chatcut':
        return {'handoff': (PROJECT / 'CHATCUT.md').read_text(encoding='utf8')}
    if command == 'jianying':
        return {'handoff': (PROJECT / 'JIANYING.md').read_text(encoding='utf8')}
    if command == 'design':
        return design()
    if command not in COMMANDS:
        raise ValueError('Unsupported motion command')
    launcher = Path(os.environ.get('YIPAI_HYPERFRAMES_CLI') or Path.home() / '.claude/skills/hyperframes/scripts/plugin-cli.mjs').resolve()
    if not launcher.is_file():
        raise FileNotFoundError('HyperFrames launcher not found; set YIPAI_HYPERFRAMES_CLI to plugin-cli.mjs')
    r = subprocess.run(['node', str(launcher), command, '--json'], cwd=PROJECT,
                       env={**os.environ, 'HYPERFRAMES_NO_TELEMETRY': '1'},
                       stdin=subprocess.DEVNULL, capture_output=True,
                       encoding='utf8', errors='replace', timeout=115)
    try:
        report = json.loads(r.stdout)
    except ValueError:
        return {'ok': False, 'exit_code': r.returncode, 'diagnostic': (r.stderr + r.stdout)[-4000:]}
    return {'ok': r.returncode == 0 and report.get('ok', True), 'exit_code': r.returncode, 'report': report}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=COMMANDS)
    result = run(parser.parse_args().command)
    print(json.dumps(result, ensure_ascii=True))
    raise SystemExit(0 if result.get('ok', True) else 1)
