// Minebeat HQ : rassemble les chiffres importants de tous les projets (lecture seule).
// Mot de passe du panneau : secret HQ_PASSWORD. Clé partagée avec Quiet Sense : secret HQ_KEY.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { sendPush, type Sub, type Vapid } from './push.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const enc = new TextEncoder();
async function same(a: string, b: string) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0; for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i]; return d === 0;
}
async function timed<T>(p: Promise<T>, ms: number): Promise<T> {
  return await Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
const safe = async <T>(f: () => Promise<T>): Promise<T | { error: string }> => {
  try { return await f(); } catch (e) { return { error: String((e as any)?.message || e) }; }
};

// Début de la journée et du mois à l'heure de Tunis (UTC+1)
function tunisStarts() {
  const now = new Date(Date.now() + 3600e3);
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 3600e3;
  const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 3600e3;
  return { day: new Date(day).toISOString(), week: new Date(day - 6 * 864e5).toISOString(), month: new Date(month).toISOString() };
}

const SITES: { id: string; name: string; url: string; api?: string }[] = [
  // Quiet Sense : la page d'accueil ET la liste des capes (/api/products), qui dépend de la base D1
  { id: 'quiet-sense', name: 'Quiet Sense', url: 'https://quiet-sense.com', api: 'https://quiet-sense.com/api/products' },
  { id: 'bjr', name: 'Billie Jean Records', url: 'https://billiejeanrecords.com' },
  { id: 'floriqa', name: 'Floriqa', url: 'https://floriqa.xyz' },
  { id: 'minebeat', name: 'Minebeat Studios', url: 'https://minebeatstudios.com' },
  { id: 'egoshot', name: 'EgoShot (jeu)', url: 'https://hamedkm.github.io/egoshot-play/' },
  { id: 'paradisme', name: 'Paradisme', url: 'https://paradisme.pages.dev' },
  { id: 'voice', name: 'Serveur vocal EgoShot (OVH)', url: 'https://voice.minebeatstudios.com' },
  { id: 'kolchay', name: 'KolChay', url: 'https://kolchay.pages.dev/' },
];
const DOMAINS = ['quiet-sense.com', 'billiejeanrecords.com', 'floriqa.xyz', 'minebeatstudios.com', 'minebeat.org'];

async function checkSite(s: typeof SITES[number]) {
  const t = Date.now();
  try {
    const r = await timed(fetch(s.url, { redirect: 'follow', headers: { 'User-Agent': 'MinebeatHQ/1.0' } }), 9000);
    await r.body?.cancel();
    if (r.status >= 500 || !s.api) return { ...s, ok: r.status < 500, status: r.status, ms: Date.now() - t };
    // la page répond : on vérifie aussi que la liste des capes sort bien de la base
    try {
      const a = await timed(fetch(s.api, { headers: { 'User-Agent': 'MinebeatHQ/1.0', Accept: 'application/json' } }), 9000);
      const j = a.ok ? await a.json().catch(() => null) : (await a.body?.cancel(), null);
      const n = Array.isArray(j?.products) ? j.products.length : -1;
      if (n > 0) return { ...s, ok: true, status: r.status, ms: Date.now() - t, api_status: a.status, products: n };
      return { ...s, ok: false, status: a.status, ms: Date.now() - t, api_status: a.status, products: Math.max(0, n),
        error: a.ok ? 'La liste des capes est vide ou illisible' : `La liste des capes ne répond pas (erreur ${a.status})` };
    } catch (e) {
      return { ...s, ok: false, status: 0, ms: Date.now() - t, error: 'Liste des capes : ' + String((e as any)?.message || e) };
    }
  } catch (e) {
    return { ...s, ok: false, status: 0, ms: Date.now() - t, error: String((e as any)?.message || e) };
  }
}
async function domainExpiry(d: string) {
  try {
    const r = await timed(fetch('https://rdap.org/domain/' + d, { headers: { Accept: 'application/rdap+json' } }), 8000);
    if (!r.ok) return { domain: d, expires: null };
    const j = await r.json();
    const ev = (j.events || []).find((e: any) => e.eventAction === 'expiration');
    return { domain: d, expires: ev?.eventDate || null };
  } catch { return { domain: d, expires: null }; }
}

async function quietSense() {
  const key = (Deno.env.get('HQ_KEY') || '').trim();
  if (!key) return { error: 'HQ_KEY manquant dans Supabase' };
  const r = await timed(fetch('https://quiet-sense.com/api/hq/summary', { headers: { 'x-hq-key': key } }), 9000);
  if (r.status === 503) return { error: 'HQ_KEY manquant dans Cloudflare' };
  if (r.status === 401) return { error: 'HQ_KEY différent entre Supabase et Cloudflare' };
  if (r.status === 404) return { error: 'Guichet pas encore en ligne sur quiet-sense.com' };
  if (!r.ok) return { error: 'Quiet Sense a répondu ' + r.status };
  return await r.json();
}

// ---------- Cloudflare : quotas gratuits du jour (compte Quiet Sense / Floriqa) ----------
// Jeton API en lecture seule « Account Analytics: Read » dans le secret Supabase CF_API_TOKEN.
// Les quotas se remettent à zéro à minuit UTC (1 h à Tunis).
const CF_LIMITS = { d1_rows_read: 5_000_000, d1_rows_written: 100_000, workers_requests: 100_000, kv_reads: 100_000, kv_writes: 1_000 };
const CF_ALERT = 0.7; // alerte à 70 %
async function cloudflare() {
  const token = (Deno.env.get('CF_API_TOKEN') || '').trim();
  const account = (Deno.env.get('CF_ACCOUNT_ID') || '9b762959cabdf2dcdcd902f0d7981d7e').trim();
  if (!token) return { error: 'Jeton Cloudflare (CF_API_TOKEN) pas encore ajouté dans Supabase' };
  const now = new Date(); const day = now.toISOString().slice(0, 10);
  const gql = async (body: string, withTime: boolean) => { // chaque requête ne déclare que les variables qu'elle utilise
    const decl = withTime ? '$acc: string!, $day: Date!, $from: Time!, $to: Time!' : '$acc: string!, $day: Date!';
    const query = `query(${decl}) { viewer { accounts(filter: { accountTag: $acc }) { ${body} } } }`;
    const variables: Record<string, string> = { acc: account, day };
    if (withTime) { variables.from = day + 'T00:00:00Z'; variables.to = now.toISOString(); }
    const r = await timed(fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    }), 9000);
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || j.errors?.length) throw new Error('Cloudflare : ' + (j?.errors?.[0]?.message || 'réponse ' + r.status));
    return j.data?.viewer?.accounts?.[0] || {};
  };
  // D1 + Workers d'un côté, KV de l'autre : si l'un échoue, l'autre reste affiché
  const [main, kvr] = await Promise.allSettled([
    gql(`d1: d1AnalyticsAdaptiveGroups(limit: 100, filter: { date_geq: $day, date_leq: $day }) { sum { readQueries writeQueries rowsRead rowsWritten } }
      w: workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $from, datetime_leq: $to }) { sum { requests errors } dimensions { scriptName } }`, true),
    gql(`kv: kvOperationsAdaptiveGroups(limit: 100, filter: { date_geq: $day, date_leq: $day }) { sum { requests } dimensions { actionType } }`, false),
  ]);
  if (main.status === 'rejected') return { error: String(main.reason?.message || main.reason) };
  const a = main.value;
  const sum = (list: any[], k: string) => (list || []).reduce((t, x) => t + (+x.sum?.[k] || 0), 0);
  const byScript: Record<string, number> = {};
  for (const x of a.w || []) byScript[x.dimensions?.scriptName || '?'] = (byScript[x.dimensions?.scriptName || '?'] || 0) + (+x.sum?.requests || 0);
  const kv = kvr.status === 'fulfilled' ? (kvr.value.kv || []) : null;
  const kvSum = (types: string[]) => kv ? kv.filter((x: any) => types.includes(x.dimensions?.actionType)).reduce((t: number, x: any) => t + (+x.sum?.requests || 0), 0) : null;
  return {
    day, at: now.toISOString(), limits: CF_LIMITS, alert_ratio: CF_ALERT,
    d1_rows_read: sum(a.d1, 'rowsRead'), d1_rows_written: sum(a.d1, 'rowsWritten'),
    d1_queries: sum(a.d1, 'readQueries') + sum(a.d1, 'writeQueries'),
    workers_requests: sum(a.w, 'requests'), workers_errors: sum(a.w, 'errors'), workers_by_script: byScript,
    kv_reads: kvSum(['read']), kv_writes: kvSum(['write', 'delete']),
    kv_error: kvr.status === 'rejected' ? String(kvr.reason?.message || kvr.reason) : null,
  };
}

async function count(q: any) { const { count, error } = await q; if (error) throw error; return count || 0; }

async function floriqa(db: any, t: ReturnType<typeof tunisStarts>) {
  const head = { count: 'exact', head: true };
  const { data: bk, error } = await db.from('floriqa_bookings').select('id,status,created_at,artist_name,event,city,dates').order('created_at', { ascending: false }).limit(500);
  if (error) throw error;
  const by: Record<string, number> = {};
  for (const b of bk || []) by[b.status] = (by[b.status] || 0) + 1;
  return {
    bookings: by,
    bookings_week: (bk || []).filter((b: any) => b.created_at >= t.week).length,
    recent: (bk || []).filter((b: any) => b.status === 'new').slice(0, 5),
    new_ids: (bk || []).filter((b: any) => b.status === 'new').map((b: any) => ({ id: b.id, artist: b.artist_name, event: b.event, city: b.city })),
    access_list: ((await db.from('floriqa_access_requests').select('user_id,display_name').limit(200)).data || []),
    access_requests: await count(db.from('floriqa_access_requests').select('user_id', head)),
    members: await count(db.from('floriqa_members').select('user_id', head)),
    projects: await count(db.from('floriqa_projects').select('id', head)),
    files_week: await count(db.from('floriqa_files').select('id', head).gte('created_at', t.week)),
    comments_week: await count(db.from('floriqa_comments').select('id', head).gte('created_at', t.week)),
  };
}

async function egoshot(db: any, t: ReturnType<typeof tunisStarts>) {
  const head = { count: 'exact', head: true };
  const live = new Date(Date.now() - 10 * 60e3).toISOString();
  const { data: rooms } = await db.from('egoshot_rooms').select('status,players,tv').gte('updated_at', live);
  const { data: ads } = await db.from('egoshot_ad_claims').select('ads').gte('created_at', t.day).limit(100000);
  return {
    players: await count(db.from('egoshot_players').select('id', head)),
    players_today: await count(db.from('egoshot_players').select('id', head).gte('created_at', t.day)),
    players_week: await count(db.from('egoshot_players').select('id', head).gte('created_at', t.week)),
    players_month: await count(db.from('egoshot_players').select('id', head).gte('created_at', t.month)),
    banned: await count(db.from('egoshot_players').select('id', head).eq('banned', true)),
    rooms_live: (rooms || []).length,
    playing_now: (rooms || []).filter((r: any) => r.status === 'playing').reduce((s: number, r: any) => s + (r.players || 0), 0),
    in_lobby_now: (rooms || []).filter((r: any) => r.status !== 'playing').reduce((s: number, r: any) => s + (r.players || 0), 0),
    matches_today: await count(db.from('egoshot_matches').select('match_id', head).gte('created_at', t.day)),
    matches_week: await count(db.from('egoshot_matches').select('match_id', head).gte('created_at', t.week)),
    ads_today: (ads || []).reduce((s: number, a: any) => s + (a.ads || 0), 0),
  };
}

async function paradisme(db: any, t: ReturnType<typeof tunisStarts>) {
  const head = { count: 'exact', head: true };
  const recent = new Date(Date.now() - 3 * 3600e3).toISOString();
  return {
    games_today: await count(db.from('rooms').select('id', head).gte('created_at', t.day)),
    games_week: await count(db.from('rooms').select('id', head).gte('created_at', t.week)),
    live_now: await count(db.from('rooms').select('id', head).gte('created_at', recent).not('status', 'in', '(finished,finished_tie)')),
    players_week: await count(db.from('room_players').select('id', head).gte('joined_at', t.week)),
    questions: await count(db.from('questions').select('id', head).eq('is_active', true).is('deleted_at', null)),
    questions_week: await count(db.from('questions').select('id', head).gte('created_at', t.week).is('deleted_at', null)),
  };
}

// ---------- KolChay ----------
const KC_RUNNING = ['assigned', 'en_route', 'start_requested', 'in_progress', 'payment_requested'];
const fr = (j: any) => (j && (j.fr || j.en || Object.values(j)[0])) || '';
async function kolchay(db: any, t: ReturnType<typeof tunisStarts>) {
  const head = { count: 'exact', head: true };
  const [svc, open, running, doneMonth, pros, skills, props, disputes, reports, missing, src, tv] = await Promise.all([
    db.from('kc_services').select('id,name'),
    db.from('kc_requests').select('id,code,service_id,city,price,created_at').eq('status', 'open').order('created_at', { ascending: false }).limit(200),
    db.from('kc_requests').select('id', head).in('status', KC_RUNNING),
    db.from('kc_requests').select('price').eq('status', 'done').gte('updated_at', t.month).limit(10000),
    db.from('kc_pros').select('user_id,display_name').eq('status', 'pending').limit(200),
    db.from('kc_pro_skills').select('pro_id,service_id').eq('status', 'pending').limit(200),
    db.from('kc_service_proposals').select('id,label').eq('status', 'pending').limit(200),
    db.from('kc_rating_disputes').select('id').eq('status', 'open').limit(200),
    db.from('kc_dir_reports').select('id', head).eq('status', 'pending'),
    db.from('kc_dir_missing').select('id', head).eq('done', false),
    db.from('kc_dir_sources').select('id,last_error').eq('enabled', true),
    db.from('kc_tv_sources').select('id,last_error').eq('enabled', true),
  ]);
  for (const r of [svc, open, doneMonth, pros, skills, props, disputes]) if (r.error) throw r.error;
  const name = new Map((svc.data || []).map((x: any) => [x.id, fr(x.name)]));
  const done = doneMonth.data || [];
  return {
    open: (open.data || []).length,
    running: running.count || 0,
    done_month: done.length,
    revenue_month: done.reduce((s: number, r: any) => s + (+r.price || 0), 0),
    requests_today: await count(db.from('kc_requests').select('id', head).gte('created_at', t.day)),
    requests_week: await count(db.from('kc_requests').select('id', head).gte('created_at', t.week)),
    clients: await count(db.from('kc_profiles').select('id', head)),
    pros_active: await count(db.from('kc_pros').select('user_id', head).eq('status', 'active')),
    open_list: (open.data || []).map((r: any) => ({ id: r.id, code: r.code, service: name.get(r.service_id) || 'Service', city: r.city, price: r.price, created_at: r.created_at })),
    pros_pending: pros.data || [],
    skills_pending: (skills.data || []).map((x: any) => ({ key: x.pro_id + ':' + x.service_id, service: name.get(x.service_id) || 'Service' })),
    proposals_pending: props.data || [],
    disputes_open: disputes.data || [],
    dir_reports: reports.count || 0,
    dir_missing: missing.count || 0,
    sources_err: (src.data || []).filter((x: any) => x.last_error).length + (tv.data || []).filter((x: any) => x.last_error).length,
    sources_total: (src.data || []).length + (tv.data || []).length,
  };
}

// ---------- CRM (tâches et sujets, projet Atlas) ----------
const tunisToday = () => new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
const tunisHour = () => new Date(Date.now() + 3600e3).getUTCHours();
async function crm(db: any) {
  const c = await cfg(db, 'atlas_crm');
  if (!c) return { error: 'CRM non relié' };
  const r = await timed(fetch(c.url, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: c.anon }, body: JSON.stringify({ p_key: c.key }) }), 9000);
  if (!r.ok) return { error: 'Le CRM a répondu ' + r.status };
  const j = await r.json();
  const now = Date.now(), today = tunisToday(), in7 = new Date(now + 3600e3 + 7 * 864e5).toISOString().slice(0, 10);
  const tasks = (j.tasks || []).map((t: any) => ({
    ...t,
    late: !!(t.due_date && t.due_date < today),
    today: t.due_date === today,
    reminded: !!(t.remind_at && new Date(t.remind_at).getTime() <= now),
  }));
  const now_list = tasks.filter((t: any) => t.late || t.today || t.reminded);
  const soon = tasks.filter((t: any) => !now_list.includes(t) && ((t.due_date && t.due_date <= in7) || (t.remind_at && t.remind_at.slice(0, 10) <= in7)));
  const topics = j.topics || [];
  return {
    open_tasks: tasks.length,
    now: now_list, soon, late: tasks.filter((t: any) => t.late).length,
    topics_high: topics.filter((t: any) => t.priority === 'haute'),
    topics_open: topics.length,
    done_week: j.done_week || 0,
    all_tasks: tasks,
  };
}

async function collect(db: any, withDomains: boolean, withCf = true) {
  const t = tunisStarts();
  const [qs, fl, eg, pa, sites, domains, supa, kc, cr, cf] = await Promise.all([
    safe(quietSense),
    safe(() => floriqa(db, t)),
    safe(() => egoshot(db, t)),
    safe(() => paradisme(db, t)),
    Promise.all(SITES.map(checkSite)),
    withDomains ? Promise.all(DOMAINS.map(domainExpiry)) : Promise.resolve([] as any[]),
    safe(async () => { const { data, error } = await db.rpc('hq_db_stats'); if (error) throw error; return data; }),
    safe(() => kolchay(db, t)),
    safe(() => crm(db)),
    withCf ? safe(cloudflare) : Promise.resolve(null),
  ]);
  return {
    ok: true,
    at: new Date().toISOString(),
    projects: { quiet_sense: qs, floriqa: fl, egoshot: eg, paradisme: pa, kolchay: kc, crm: cr, bjr: { connected: false } },
    sites, domains, cloudflare: cf,
    supabase: { project: 'Paradisme', limits: { db_bytes: 500 * 1024 * 1024, storage_bytes: 1024 * 1024 * 1024 }, ...(supa as any) },
  } as any;
}

const cfg = async (db: any, key: string) => (await db.from('hq_config').select('value').eq('key', key).maybeSingle()).data?.value;
const dt = (m: number) => new Intl.NumberFormat('fr-FR').format(Math.round((m || 0) / 1000)) + ' DT';
const PAY: Record<string, string> = { cod: 'à la livraison', card: 'payée par carte', preorder: 'précommande' };
const HQ = 'https://hq.minebeat.org/';

async function notifyAll(db: any, items: { title: string; body: string; url?: string; tag?: string }[]) {
  if (!items.length) return { sent: 0 };
  await db.from('hq_notif_log').insert(items.map((i) => ({ title: i.title, body: i.body, url: i.url || HQ })));
  const vapid = await cfg(db, 'vapid') as Vapid;
  const { data: subs } = await db.from('hq_push_subs').select('endpoint,p256dh,auth');
  let list = items;
  if (list.length > 5) list = [...items.slice(0, 4), { title: 'Minebeat HQ', body: `+ ${items.length - 4} autres choses à traiter`, url: HQ, tag: 'hq-more' }];
  let sent = 0;
  for (const s of (subs || []) as Sub[]) {
    for (const it of list) {
      try {
        const r = await sendPush(s, { url: HQ, ...it }, vapid);
        if ((r as any).gone) { await db.from('hq_push_subs').delete().eq('endpoint', s.endpoint); break; }
        sent++;
      } catch (e) { console.error('push', String(e)); }
    }
  }
  return { sent };
}

// Compare l'état actuel au précédent et prévient de ce qui est nouveau
async function scan(db: any) {
  const today = new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
  const prev = (await db.from('hq_state').select('value').eq('key', 'scan').maybeSingle()).data?.value as any;
  const st: any = prev ? structuredClone(prev) : { qs_seen: [], fl_seen: [], acc_seen: [], low_seen: [], down: {}, dom_day: '', dom_alerted: {} };
  const cfDue = Date.now() - (st.cf_at || 0) >= 5 * 60e3; // quotas Cloudflare : toutes les 5 min
  const d = await collect(db, st.dom_day !== today, cfDue);
  const out: { title: string; body: string; url?: string; tag?: string }[] = [];
  const P = d.projects;

  const qs = P.quiet_sense;
  if (!qs.error) {
    const qsFirst = !st.qs_init; st.qs_init = true; // première lecture réussie : on mémorise sans prévenir
    for (const o of [...(qs.recent || [])].reverse()) {
      if (st.qs_seen.includes(o.number)) continue;
      st.qs_seen.push(o.number);
      if (!qsFirst) out.push({ title: '🛍️ Quiet Sense · nouvelle commande', body: `${o.number} · ${o.customer_name || 'client'} · ${dt(o.total)} · ${PAY[o.payment_method] || o.payment_method}`, url: 'https://quiet-sense.com/admin', tag: 'qs-' + o.number });
    }
    st.qs_seen = st.qs_seen.slice(-200);
    const low = (qs.low_stock || []).map((p: any) => p.name);
    const newLow = low.filter((n: string) => !st.low_seen.includes(n));
    if (newLow.length && !qsFirst) out.push({ title: '📦 Quiet Sense · stock bas', body: newLow.slice(0, 3).join(', ') + (newLow.length > 3 ? ` et ${newLow.length - 3} autres` : ''), url: 'https://quiet-sense.com/admin', tag: 'qs-low' });
    st.low_seen = low;
  }
  const fl = P.floriqa;
  if (!fl.error) {
    const flFirst = !st.fl_init; st.fl_init = true;
    for (const b of fl.new_ids || []) {
      if (st.fl_seen.includes(b.id)) continue;
      st.fl_seen.push(b.id);
      if (!flFirst) out.push({ title: '🎤 Floriqa · demande de booking', body: [b.artist, b.event, b.city].filter(Boolean).join(' · '), url: 'https://floriqa.xyz/admin/', tag: 'fl-' + b.id });
    }
    st.fl_seen = st.fl_seen.slice(-300);
    for (const a of fl.access_list || []) {
      if (st.acc_seen.includes(a.user_id)) continue;
      st.acc_seen.push(a.user_id);
      if (!flFirst) out.push({ title: "🔑 Floriqa · demande d'accès à la room", body: a.display_name || 'Nouvel artiste', url: 'https://floriqa.xyz/admin/', tag: 'fl-acc-' + a.user_id });
    }
    st.acc_seen = st.acc_seen.slice(-300);
  }
  const kc = P.kolchay;
  if (kc && !kc.error) {
    const kFirst = !st.kc_init; st.kc_init = true;
    const KA = 'https://kolchay.pages.dev/admin/';
    const seen = (k: string) => (st[k] ||= []);
    const fresh = (k: string, id: string) => { const l = seen(k); if (l.includes(id)) return false; l.push(id); if (l.length > 300) l.splice(0, l.length - 300); return !kFirst; };
    for (const r of [...kc.open_list].reverse()) if (fresh('kc_req', r.id)) out.push({ title: '🧰 KolChay · nouvelle demande', body: [r.code ? '#' + r.code : '', r.service, r.city, r.price ? r.price + ' DT' : ''].filter(Boolean).join(' · '), url: KA, tag: 'kc-' + r.id });
    for (const p of kc.pros_pending) if (fresh('kc_pro', p.user_id)) out.push({ title: '🪪 KolChay · prestataire à valider', body: p.display_name || 'Nouveau prestataire', url: KA, tag: 'kc-pro-' + p.user_id });
    for (const x of kc.skills_pending) if (fresh('kc_skill', x.key)) out.push({ title: '✅ KolChay · service à valider', body: `Demande pour « ${x.service} »`, url: KA, tag: 'kc-sk-' + x.key });
    for (const x of kc.proposals_pending) if (fresh('kc_prop', String(x.id))) out.push({ title: '💡 KolChay · nouveau service proposé', body: x.label || 'Proposition d\'un prestataire', url: KA, tag: 'kc-pp-' + x.id });
    for (const x of kc.disputes_open) if (fresh('kc_disp', String(x.id))) out.push({ title: '⚖️ KolChay · contestation d\'avis', body: 'Un avis est contesté, à arbitrer', url: KA, tag: 'kc-d-' + x.id });
  }
  const cr = P.crm;
  if (cr && !cr.error) {
    const today = tunisToday(), h = tunisHour(), CU = HQ + '#crm';
    const rem = (st.crm_rem ||= []);
    const lbl = (t: any) => `${t.number} · ${t.title}`;
    for (const t of cr.all_tasks) {
      if (!t.remind_at) continue;
      const due = new Date(t.remind_at).getTime();
      const k = t.id + '@' + t.remind_at;
      if (due > Date.now() || rem.includes(k)) continue;
      rem.push(k);
      if (Date.now() - due < 36 * 3600e3) out.push({ title: (t.priority === 'haute' ? '⏰❗ ' : '⏰ ') + 'Rappel CRM', body: lbl(t) + (t.due_date ? ` · échéance ${t.due_date.split('-').reverse().join('/')}` : ''), url: CU, tag: 'crm-r-' + t.id });
    }
    if (rem.length > 300) rem.splice(0, rem.length - 300);
    if (h >= 8 && st.crm_due_day !== today) {
      st.crm_due_day = today;
      const td = cr.all_tasks.filter((t: any) => t.today);
      if (td.length) out.push({ title: '📅 CRM · à faire aujourd\'hui', body: td.length === 1 ? lbl(td[0]) : `${td.length} tâches : ` + td.map((t: any) => t.number).join(', '), url: CU, tag: 'crm-today' });
      if (cr.late) out.push({ title: '⚠️ CRM · tâches en retard', body: `${cr.late} tâche${cr.late > 1 ? 's' : ''} en retard dans ton CRM`, url: CU, tag: 'crm-late' });
    }
    const tFirst = !st.crm_init; st.crm_init = true;
    const tseen = (st.crm_topics ||= []);
    for (const t of cr.topics_high) {
      if (tseen.includes(t.id)) continue;
      tseen.push(t.id);
      if (!tFirst) out.push({ title: '📌 CRM · sujet important', body: `${t.number} · ${t.title}`, url: CU, tag: 'crm-t-' + t.id });
    }
    const wk = new Date(Date.now() + 3600e3); const monday = wk.getUTCDay() === 1;
    if (monday && h >= 9 && st.crm_week !== today && cr.topics_high.length) {
      st.crm_week = today;
      out.push({ title: '📌 CRM · sujets importants ouverts', body: `${cr.topics_high.length} sujet${cr.topics_high.length > 1 ? 's' : ''} prioritaire${cr.topics_high.length > 1 ? 's' : ''} à suivre cette semaine`, url: CU, tag: 'crm-week' });
    }
  }
  for (const s of d.sites) {
    const n = s.ok ? 0 : (st.down[s.id] || 0) + 1;
    if (n === 2) out.push({ title: '🔴 Site hors ligne', body: (s as any).error && (s as any).api_status !== undefined ? `${s.name} : ${(s as any).error}` : `${s.name} ne répond plus`, url: HQ, tag: 'down-' + s.id });
    if (n === 0 && (st.down[s.id] || 0) >= 2) out.push({ title: '🟢 Site rétabli', body: `${s.name} répond de nouveau`, url: HQ, tag: 'down-' + s.id });
    st.down[s.id] = n;
  }
  const cf = d.cloudflare;
  if (cfDue) st.cf_at = Date.now();
  if (cf && !cf.error) {
    st.cf_alerted ||= {};
    const fmt = (v: number) => new Intl.NumberFormat('fr-FR').format(Math.round(v));
    const checks: [string, number, number, string][] = [
      ['d1_rows_read', cf.d1_rows_read, CF_LIMITS.d1_rows_read, 'lignes lues D1 (base Quiet Sense)'],
      ['workers_requests', cf.workers_requests, CF_LIMITS.workers_requests, 'requêtes Workers'],
      ...(cf.kv_reads == null ? [] : [['kv_reads', cf.kv_reads, CF_LIMITS.kv_reads, 'lectures KV (photos Quiet Sense)'] as [string, number, number, string]]),
    ];
    for (const [k, v, lim, label] of checks) {
      const key = cf.day + ':' + k;
      if (v >= lim * CF_ALERT && !st.cf_alerted[key]) {
        st.cf_alerted[key] = true;
        out.push({ title: '⚠️ Cloudflare · quota du jour à ' + Math.round(v / lim * 100) + ' %', body: `${fmt(v)} ${label} sur ${fmt(lim)} autorisées aujourd'hui. Au-delà, le site est coupé jusqu'à 1 h (heure de Tunis).`, url: HQ, tag: 'cf-' + k });
      }
    }
    for (const k of Object.keys(st.cf_alerted)) if (!k.startsWith(cf.day)) delete st.cf_alerted[k];
  }
  if (st.dom_day !== today && d.domains.length) {
    st.dom_day = today;
    for (const x of d.domains) {
      if (!x.expires) continue;
      const days = Math.floor((new Date(x.expires).getTime() - Date.now()) / 864e5);
      const lvl = days <= 7 ? 7 : days <= 30 ? 30 : 0;
      if (lvl && st.dom_alerted[x.domain] !== lvl) out.push({ title: '🌐 Nom de domaine', body: `${x.domain} expire dans ${days} jours`, url: HQ, tag: 'dom-' + x.domain });
      st.dom_alerted[x.domain] = lvl;
    }
  }
  await db.from('hq_state').upsert({ key: 'scan', value: st, updated_at: new Date().toISOString() });
  const r = await notifyAll(db, out);
  return { events: out.length, ...r };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  let body: any; try { body = await req.json(); } catch { return json({ error: 'json' }, 400); }
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  // Vérification automatique chaque minute (lancée par la base elle-même)
  if (body.action === 'scan') {
    const secret = String(await cfg(db, 'cron_secret') || '');
    if (!secret || typeof body.cron !== 'string' || !(await same(body.cron, secret))) return json({ error: 'forbidden' }, 403);
    try { return json({ ok: true, ...(await scan(db)) }); } catch (e) { return json({ error: String((e as any)?.message || e) }, 500); }
  }

  const pw = (Deno.env.get('HQ_PASSWORD') || '').trim();
  if (!pw || pw.length < 8) return json({ error: 'not_configured' }, 503);
  if (typeof body?.password !== 'string' || !(await same(body.password.trim(), pw))) {
    await new Promise((r) => setTimeout(r, 900));
    return json({ error: 'password' }, 401);
  }
  if (body.action === 'check') return json({ ok: true });
  if (body.action === 'subscribe') {
    const s = body.sub || {};
    if (typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || !s.keys?.p256dh || !s.keys?.auth) return json({ error: 'sub' }, 400);
    const { error } = await db.from('hq_push_subs').upsert({ endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, label: String(body.label || '').slice(0, 60) });
    return error ? json({ error: error.message }, 500) : json({ ok: true });
  }
  if (body.action === 'unsubscribe') {
    await db.from('hq_push_subs').delete().eq('endpoint', String(body.endpoint || ''));
    return json({ ok: true });
  }
  if (body.action === 'devices') {
    const { data } = await db.from('hq_push_subs').select('label,created_at').order('created_at');
    return json({ ok: true, devices: data || [] });
  }
  if (body.action === 'history') {
    const { data } = await db.from('hq_notif_log').select('title,body,url,created_at').order('created_at', { ascending: false }).limit(40);
    return json({ ok: true, items: data || [] });
  }
  if (body.action === 'test') {
    return json({ ok: true, ...(await notifyAll(db, [{ title: 'Minebeat HQ', body: 'Les notifications fonctionnent ✅', url: HQ, tag: 'hq-test' }])) });
  }
  const d = await collect(db, true);
  for (const k of ['new_ids', 'access_list']) delete (d.projects.floriqa as any)?.[k];
  const K = d.projects.kolchay as any;
  if (K && !K.error) { K.open_recent = K.open_list.slice(0, 5); K.pros_pending = K.pros_pending.length; K.skills_pending = K.skills_pending.length; K.proposals_pending = K.proposals_pending.length; K.disputes_open = K.disputes_open.length; delete K.open_list; }
  if (d.projects.crm && !d.projects.crm.error) delete d.projects.crm.all_tasks;
  return json(d);
});
