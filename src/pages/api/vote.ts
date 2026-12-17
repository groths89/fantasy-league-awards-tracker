import type { APIRoute } from 'astro';
import { all, get, run, tx, getSetting } from '../../lib/db.ts';

export const POST: APIRoute = async ({ request, redirect, locals }) => {
  const form = await request.formData();
  const token = String(form.get('token') ?? '');
  const back = (q: string) => redirect(`/vote/${encodeURIComponent(token)}?${q}`);
  const voter = get<any>('SELECT * FROM voters WHERE token = ?', token);
  if (!voter) return new Response('Invalid ballot link', { status: 404 });
  const manager = get<any>(
    'SELECT manager_guid FROM teams WHERE season = ? AND team_key = ?',
    voter.season,
    voter.team_key,
  );
  if (!locals.user || (manager?.manager_guid !== locals.user.yahooGuid && voter.team_key !== locals.user.teamKey)) {
    return new Response('This ballot link is assigned to a different Yahoo league manager.', { status: 403 });
  }

  const ballot = getSetting<{ published: boolean; closes: string | null }>('ballot', { published: false, closes: null });
  if (!ballot.published) return back('err=Voting+is+not+open');
  if (ballot.closes && Date.now() > new Date(ballot.closes).getTime()) return back('err=Voting+has+closed');
  if (voter.voted_at) return back('err=You+already+voted');

  const awards = all<any>('SELECT id FROM awards WHERE season = ? AND kind = ? AND on_ballot = 1 AND archived = 0', voter.season, 'poll');
  const picks: [number, string][] = [];
  for (const a of awards) {
    const nid = Number(form.get(`award_${a.id}`));
    if (!nid) continue;
    const n = get<any>('SELECT * FROM nominees WHERE id = ? AND award_id = ?', nid, a.id);
    if (!n) continue;
    if (n.team_key && n.team_key === voter.team_key) return back('err=You+cannot+vote+for+your+own+team');
    picks.push([a.id, n.team_key ?? `nominee:${n.id}`]);
  }
  if (!picks.length) return back('err=Pick+at+least+one+winner');

  tx(() => {
    for (const [awardId, key] of picks) {
      run('INSERT OR REPLACE INTO votes (award_id, voter_id, team_key) VALUES (?,?,?)', awardId, voter.id, key);
    }
    run('UPDATE voters SET voted_at = CURRENT_TIMESTAMP WHERE id = ?', voter.id);
  });
  return back('done=1');
};
