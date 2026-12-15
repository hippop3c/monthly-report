"""Fetch a completed Taipei-local date and publish sanitized hourly shards to a checkout."""

import argparse
from collections import Counter
from datetime import date, datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory


FETCHER_RELATIVE = Path('monthly-report/outputs/01a0c1d5-a6fd-7252-a0d1-23864c1ef07b/weekly_20260921_0927/fetch_weekday_inputs.py')
TIMEZONE = timezone(timedelta(hours=8))
CITIES = (('taipei', '5001', '2', '台北'), ('newtaipei', '5002', '1', '新北'))
DATA_PATH = Path('dist/hourly-station-dashboard/data')


def git(repo, *arguments):
    return subprocess.run(['git', '-C', str(repo), *arguments], check=True, text=True,
                          encoding='utf-8', stdout=subprocess.PIPE).stdout.strip()


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def check_day(data, day):
    manifest = read_json(data / 'index.json')
    selected = [entry for entry in manifest['days'] if entry['date'] == day]
    if len(selected) != 1:
        return False
    entry = selected[0]
    if not entry['inventory'] or not entry['usage'] or entry['file'] != f'{day}.json':
        return False
    shard = read_json(data / entry['file'])
    if shard['date'] != day or any(shard['totals'].get(city, 0) <= 0 for _, _, _, city in CITIES):
        return False
    inventory = Counter(str(row[0])[:4] for row in shard['inventory'])
    usage = Counter(str(row[0])[:4] for row in shard['usage'])
    return all(inventory[prefix] >= 1000 and usage[prefix] >= 1000 for _, prefix, _, _ in CITIES)


def fetch_sources(workspace, day, raw):
    spec = importlib.util.spec_from_file_location('existing_youbike_fetch', workspace / FETCHER_RELATIVE)
    if spec is None or spec.loader is None:
        raise ValueError('既有 VDS／CPS 登入程式無法載入')
    api = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(api)
    try:
        vds = api.authenticated_opener('VDS_TASK', 'vds', 'https://vds.youbike2.com/login')
        for slug, county, _, _ in CITIES:
            api.fetcher.download_vds(vds, slug, county, day, raw / f'vds_{slug}_{day}.xlsx')
        cps = api.authenticated_opener('CPS_TASK', 'cps', 'https://cps.youbike2.com/login')
        for slug, county, term, _ in CITIES:
            for bike_type, label in (('01', 'yb20'), ('02', 'yb20e')):
                api.fetcher.download_cps(cps, slug, county, term, bike_type, day, day,
                                         raw / f'cps_{slug}_{label}_{day}_{day}.xlsx')
    except Exception as failure:
        raise RuntimeError(f'{day} VDS／CPS 下載失敗（{type(failure).__name__}），保留已發布資料。') from None


def refresh(args):
    workspace, repo = args.workspace.resolve(), args.repo.resolve()
    day = args.date.isoformat()
    if args.date >= datetime.now(TIMEZONE).date():
        raise ValueError('請選擇已結束的台北時間日期')
    if git(repo, 'status', '--porcelain'):
        raise ValueError('更新用工作目錄有未提交變更')
    git(repo, 'fetch', 'origin', 'main')
    git(repo, 'merge', '--ff-only', 'origin/main')
    data = repo / DATA_PATH
    if not args.replace and check_day(data, day):
        print(f'{day} 已有雙北 VDS、CPS 資料')
        if args.publish:
            git(repo, 'push', 'origin', 'HEAD:main')
        return

    converter = Path(__file__).with_name('build_hourly_data.py')
    with TemporaryDirectory(prefix='hourly-station-') as temp:
        scratch = Path(temp)
        raw = scratch / 'raw'
        raw.mkdir()
        if args.raw:
            expected = [f'vds_{slug}_{day}.xlsx' for slug, _, _, _ in CITIES]
            expected += [f'cps_{slug}_{label}_{day}_{day}.xlsx' for slug, _, _, _ in CITIES
                         for label in ('yb20', 'yb20e')]
            for filename in expected:
                shutil.copyfile(args.raw / filename, raw / filename)
        else:
            fetch_sources(workspace, day, raw)
        staged = scratch / 'data'
        staged.mkdir()
        shutil.copyfile(data / 'index.json', staged / 'index.json')
        old_day = data / f'{day}.json'
        if old_day.is_file():
            shutil.copyfile(old_day, staged / old_day.name)
        subprocess.run([sys.executable, str(converter), '--start', day, '--end', day, '--workers', '1',
                        '--source', str(raw), '--output', str(staged)], check=True)
        if not check_day(staged, day):
            raise ValueError(f'{day} 雙北 VDS 或 CPS 欄位不足，保留已發布資料')
        for filename in (f'{day}.json', 'index.json'):
            target = data / filename
            temp_target = target.with_suffix('.publishing')
            shutil.copyfile(staged / filename, temp_target)
            os.replace(temp_target, target)
    if args.publish:
        paths = [str(DATA_PATH / name) for name in ('index.json', f'{day}.json')]
        git(repo, 'add', '--', *paths)
        git(repo, 'diff', '--cached', '--check')
        git(repo, 'commit', '-m', f'Update hourly station data for {day}', '--', *paths)
        git(repo, 'push', 'origin', 'HEAD:main')
        git(repo, 'fetch', 'origin', 'main')
        local = git(repo, 'rev-parse', 'HEAD')
        if local != git(repo, 'rev-parse', 'origin/main'):
            raise ValueError('GitHub 最新版本與本機提交不符')
        print(f'{day} 已推送至 GitHub 月報（{local[:8]}）')
    else:
        print(f'{day} 已寫入本機資料目錄')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workspace', type=Path, required=True, help='包含既有 VDS／CPS 取數工具的工作區')
    parser.add_argument('--repo', type=Path, required=True, help='Git 月報的專用工作目錄')
    parser.add_argument('--date', type=date.fromisoformat, default=datetime.now(TIMEZONE).date() - timedelta(days=1))
    parser.add_argument('--raw', type=Path, help='改用已下載的同日六份原始報表')
    parser.add_argument('--replace', action='store_true', help='重新擷取已存在的日期')
    parser.add_argument('--publish', action='store_true', help='提交並推送指定日期的 JSON')
    try:
        refresh(parser.parse_args())
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
