"""Import a decrypted backup twice in a fresh localhost-only database."""
import json
import os
import sys
from pathlib import Path
from psycopg2.extensions import parse_dsn
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def _entry_sig(entry):
    return (entry.get('date', ''), entry.get('mode', ''), entry.get('raw', ''), entry.get('polished', ''), entry.get('perspective', ''))


def verify_restore_equivalence(backup, first, second):
    for key in ('entries', 'pending', 'todos', 'events', 'goals', 'moods', 'abstinence', 'unfinishedJobs',
                'chapters', 'highlights'):
        assert len(first.get(key, [])) == len(second.get(key, [])), 'Repeated import changed count: ' + key
    expected = {_entry_sig(e) for e in backup['entries']}
    actual = {_entry_sig(e) for e in first['entries']}
    assert expected == actual, 'Entry content mismatch'

    def personal_records(data):
        entries = {e['id']: _entry_sig(e) for e in data['entries']}
        chapters = [{**{k: v for k, v in ch.items() if k not in ('id', 'representativeIds')},
                     'sources': [entries[i] for i in ch.get('representativeIds', []) if i in entries]}
                    for ch in data.get('chapters', [])]
        highlights = [(entries.get(h.get('entryId')), h.get('entryDate'), h.get('quote'), h.get('note'))
                      for h in data.get('highlights', [])]
        return (sorted(json.dumps(ch, sort_keys=True, ensure_ascii=False) for ch in chapters),
                sorted(highlights, key=str))

    assert personal_records(backup) == personal_records(first) == personal_records(second), 'Chapter or highlight mismatch'

    def signatures(data):
        ids = {e['id']: (e.get('date', ''), e.get('mode', ''), e.get('raw', '')) for e in data['entries']}
        return {(m['section'], m['text']): {ids[i] for i in m.get('sources', []) if i in ids}
                for m in data['profile'].get('items', [])}
    assert signatures(backup) == signatures(first), 'Memory evidence mismatch'

    def revisions(data):
        entries = {e['id']: _entry_sig(e) for e in data['entries']}
        return {(m['section'], m['text']): [
            (v['section'], v['text'], v['status'], v['updated'], v['lastVerified'],
             [entries[i] for i in v['sources'] if i in entries]) for v in m.get('revisions', [])]
                for m in data['profile'].get('items', []) if m.get('revisions')}
    assert revisions(backup) == revisions(first) == revisions(second), 'Profile revision history mismatch'

    def review_flags(data):
        return {(m['section'], m['text']): bool(m.get('reviewNeeded'))
                for m in data['profile'].get('items', [])}
    assert review_flags(backup) == review_flags(first), 'Archive reviewNeeded mismatch'
    assert review_flags(first) == review_flags(second), 'Repeated import changed reviewNeeded'

    def advice_ref_signatures(data):
        by_id = {e['id']: _entry_sig(e) for e in data['entries']}
        return {
            _entry_sig(e): {(by_id[r['id']] if r.get('id') in by_id else None, r.get('date', ''))
                            for r in (e.get('adviceRefs') or [])}
            for e in data['entries']
        }
    assert advice_ref_signatures(backup) == advice_ref_signatures(first), 'Advice refs mismatch'
    assert advice_ref_signatures(first) == advice_ref_signatures(second), 'Repeated import changed advice refs'

    expected_moods = {(m.get('date', ''), m.get('mood', '')) for m in backup.get('moods', [])}
    actual_moods = {(m.get('date', ''), m.get('mood', '')) for m in first.get('moods', [])}
    assert expected_moods == actual_moods, 'Moods mismatch'

    expected_abst = {(a.get('startDate', ''), a.get('endDate', ''), int(a.get('days') or 0), a.get('note', ''), bool(a.get('active')))
                     for a in backup.get('abstinence', [])}
    actual_abst = {(a.get('startDate', ''), a.get('endDate', ''), int(a.get('days') or 0), a.get('note', ''), bool(a.get('active')))
                   for a in first.get('abstinence', [])}
    assert expected_abst == actual_abst, 'Abstinence mismatch'

    if backup.get('formatVersion', 1) >= 2:
        expected_pending = {(p['text'], p.get('status', 'pending')) for p in backup.get('pending', [])}
        actual_pending = {(p['text'], p.get('status', 'pending')) for p in first.get('pending', [])}
        assert expected_pending == actual_pending, 'Pending state mismatch'
    for job in backup.get('unfinishedJobs', []):
        assert any(j['id'] == job['id'] and j.get('raw') == job.get('raw') for j in first.get('unfinishedJobs', [])), 'Unfinished raw missing'


def main():
    dsn = parse_dsn(os.environ['DATABASE_URL'])
    if dsn.get('host') not in ('localhost', '127.0.0.1') or dsn.get('dbname') != 'shiguang_restore':
        raise SystemExit('Restore requires a disposable localhost shiguang_restore database.')
    backup = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
    from app import db, main as service
    from fastapi.testclient import TestClient
    with db.db() as conn:
        with conn.cursor() as cur:
            cur.execute('SELECT count(*) FROM entries')
            if cur.fetchone()[0]: raise SystemExit('Restore database must be empty.')
    client = TestClient(service.app, base_url="https://testserver")
    client.post('/api/login', json={'password': os.environ['SHIGUANG_PASSWORD']}).raise_for_status()
    client.post('/api/import', json=backup).raise_for_status()
    first = client.get('/api/export/json').json()
    client.post('/api/import', json=backup).raise_for_status()
    second = client.get('/api/export/json').json()
    verify_restore_equivalence(backup, first, second)
    print('RESTORE PASS: raw/body, memory evidence, moods, adviceRefs, unfinished raw and repeated import verified.')
    print('Restored entry count:', len(first['entries']))


if __name__ == '__main__': main()
