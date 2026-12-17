import type { APIRoute } from 'astro';
import { randomBytes } from 'node:crypto';
import { all, get, run, tx, setSetting, getSetting, audit } from '../../lib/db.ts';
import { DEFAULT_THRESHOLDS, saveThresholds, ensureAwards, ensureNominees, CATEGORIES } from '../../lib/awards.ts';
import { syncHistory, syncLeague } from '../../lib/sync.ts';

const s = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
const n = (f: FormData, k: string) => Number(f.get(k));

export const POST: APIRoute = async ({ request, redirect }) => {
  const f = await request.formData();
  const action = s(f, 'action');
  const season = n(f, 'season');
  const rawBack = s(f, 'back');
  const base = rawBack.startsWith('/') && !rawBack.startsWith('//') ? rawBack : `/commish?season=${season}`;
  const done = (msg: string, isErr = false) =>
    redirect(`${base}${base.includes('?') ? '&' : '?'}${isErr ? 'err' : 'msg'}=${encodeURIComponent(msg)}`);

  try {
    switch (action) {
      case 'sync':
      case 'sync_force': {
        const r = await syncLeague({ force: action === 'sync_force' });
        audit('commish', `Manual sync: ${r.message}`);
        return done(r.message);
      }
      case 'sync_history': {
        const r = await syncHistory({ maxSeasons: 3 });
        audit('commish', r.message);
        return done(r.message);
      }
      case 'league_key': {
        setSetting('league_key', s(f, 'league_key') || null);
        audit('commish', 'Updated league key');
        return done('League key saved.');
      }
      case 'thresholds': {
        const t = { ...DEFAULT_THRESHOLDS };
        for (const k of Object.keys(t) as (keyof typeof t)[]) {
          const v = n(f, k);
          if (Number.isFinite(v)) t[k] = v;
        }
        saveThresholds(t);
        audit('commish', 'Updated formula thresholds');
        return done('Thresholds saved. Formula awards recalculated.');
      }
      case 'setup_season': {
        ensureAwards(season);
        ensureNominees(season);
        return done('Awards and nominees initialised.');
      }
      case 'add_nominee': {
        const award = n(f, 'award_id');
        const label = s(f, 'label');
        if (!label) return done('Nominee name required.', true);
        run('INSERT INTO nominees (award_id, label, note) VALUES (?,?,?)', award, label, s(f, 'note') || null);
        return done('Nominee added.');
      }
      case 'remove_nominee': {
        const id = n(f, 'nominee_id');
        run('DELETE FROM votes WHERE award_id IN (SELECT award_id FROM nominees WHERE id = ?) AND team_key = COALESCE((SELECT team_key FROM nominees WHERE id = ?), ?)', id, id, `nominee:${id}`);
        run('DELETE FROM nominees WHERE id = ?', id);
        return done('Nominee removed.');
      }
      case 'override': {
        const id = n(f, 'award_id');
        const label = s(f, 'override_label');
        run('UPDATE awards SET override_label = ?, override_note = ? WHERE id = ?', label || null, label ? s(f, 'override_note') || null : null, id);
        audit('commish', label ? `Override award #${id} → ${label}` : `Cleared override on award #${id}`);
        return done(label ? 'Winner overridden.' : 'Override cleared.');
      }
      case 'toggle_ballot': {
        const id = n(f, 'award_id');
        run('UPDATE awards SET on_ballot = 1 - on_ballot WHERE id = ?', id);
        return done('Ballot updated.');
      }
      case 'custom_award': {
        const title = s(f, 'title');
        if (!title) return done('Title required.', true);
        const slug = 'custom-' + title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + randomBytes(2).toString('hex');
        const cat = CATEGORIES.includes(s(f, 'category')) ? s(f, 'category') : CATEGORIES[2];
        const max = get<any>('SELECT COALESCE(MAX(sort), 0) m FROM awards WHERE season = ?', season)?.m ?? 0;
        tx(() => {
          run(
            `INSERT INTO awards (season, slug, category, title, blurb, kind, sort, on_ballot, is_custom) VALUES (?,?,?,?,?,'poll',?,1,1)`,
            season, slug, cat, title, s(f, 'blurb'), max + 1,
          );
          const id = get<any>('SELECT id FROM awards WHERE slug = ? AND season = ?', slug, season).id;
          run(
            `INSERT INTO nominees (award_id, team_key, label) SELECT ?, team_key, name FROM teams WHERE season = ?`,
            id, season,
          );
        });
        audit('commish', `Created custom award "${title}"`);
        return done('Custom award created.');
      }
      case 'delete_award': {
        const id = n(f, 'award_id');
        run('UPDATE awards SET archived = 1 WHERE id = ? AND is_custom = 1', id);
        return done('Award archived.');
      }
      case 'gen_voters': {
        for (const t of all<any>('SELECT team_key FROM teams WHERE season = ?', season)) {
          run('INSERT OR IGNORE INTO voters (season, team_key, token) VALUES (?,?,?)', season, t.team_key, randomBytes(12).toString('hex'));
        }
        return done('Voter links ready.');
      }
      case 'reset_voter': {
        const id = n(f, 'voter_id');
        run('DELETE FROM votes WHERE voter_id = ?', id);
        run('UPDATE voters SET voted_at = NULL WHERE id = ?', id);
        audit('commish', `Reset ballot for voter #${id}`);
        return done('Ballot reset.');
      }
      case 'ballot': {
        const closes = s(f, 'closes');
        const prev = getSetting<any>('ballot', {});
        setSetting('ballot', { ...prev, published: f.get('published') === '1', closes: closes || null });
        audit('commish', f.get('published') === '1' ? 'Published ballot' : 'Unpublished ballot');
        return done('Ballot settings saved.');
      }
      case 'sacko': {
        run(
          `INSERT INTO sacko (season, punishment, status, ack, proof, video, escrow) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(season) DO UPDATE SET punishment=excluded.punishment, status=excluded.status, ack=excluded.ack,
             proof=excluded.proof, video=excluded.video, escrow=excluded.escrow`,
          season, s(f, 'punishment'), s(f, 'status') || 'pending', f.get('ack') ? 1 : 0, f.get('proof') ? 1 : 0, f.get('video') ? 1 : 0, s(f, 'escrow'),
        );
        return done('Sacko ledger saved.');
      }
      default:
        return done('Unknown action.', true);
    }
  } catch (e: any) {
    return done(e.message ?? 'Failed', true);
  }
};
