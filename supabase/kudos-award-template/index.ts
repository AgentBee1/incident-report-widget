// kudos-award-template: reads, updates or tests one Postmark template, 46464153 "Kudos Email - Agents".
//   {}                                      -> returns the template as it is now
//   { "html": "...", "text": "..." }        -> replaces the HTML and text bodies (subject, name and layout are kept)
//   { "test_to": "you@agentbee.net" }       -> sends the live template there, filled in with the newest award on Kudos
// Callers need the x-cron-secret header, like the other Kudos functions.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const API = 'https://api.postmarkapp.com';
const ID = 46464153;

Deno.serve(async (req) => {
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const auth = await sb.rpc('edge_auth_check', { p_secret: req.headers.get('x-cron-secret') ?? '' });
  if (auth.error || auth.data !== true) return new Response('Unauthorised', { status: 401 });

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': Deno.env.get('POSTMARK_API_TOKEN')!,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return new Response(await res.text(), { status: res.status, headers: { 'Content-Type': 'application/json' } });
  };
  const body = await req.json().catch(() => ({}));

  if (body?.test_to) {
    const to = String(body.test_to).trim();
    if (!/^[^@\s,;]+@agentbee\.net$/i.test(to)) return new Response('test_to must be an @agentbee.net address', { status: 400 });
    const { data: a, error } = await sb.from('kudos_awards_public')
      .select('award_title, award_slug, agent_name, issuer_name')
      .not('issuer_name', 'is', null).order('created_at', { ascending: false }).limit(1).single();
    if (error) return new Response(error.message, { status: 500 });
    const url = `https://kudos.agentbee.net/award/${a.award_slug}`;
    const u = encodeURIComponent(url);
    return call('POST', '/email/withTemplate', {
      From: 'AgentBee <notifications@agentbee.net>',
      To: to,
      TemplateId: ID,
      TemplateModel: {
        agent_name: `[TEST] ${a.agent_name}`,
        award_title: a.award_title,
        issuing_institution: a.issuer_name,
        awards_url: url,
        linkedin_url: `https://www.linkedin.com/sharing/share-offsite/?url=${u}`,
        facebook_url: `https://www.facebook.com/sharer/sharer.php?u=${u}`,
        whatsapp_url: `https://wa.me/?text=${encodeURIComponent(`${a.agent_name} received ${a.award_title} from ${a.issuer_name}: ${url}`)}`,
      },
      MessageStream: 'kudos-notifications-agents',
    });
  }

  if (body?.html && body?.text) {
    const put = await call('PUT', `/templates/${ID}`, { HtmlBody: String(body.html), TextBody: String(body.text) });
    if (!put.ok) return put;
  }
  return call('GET', `/templates/${ID}`);
});
