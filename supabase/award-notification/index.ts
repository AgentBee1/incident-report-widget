// award-notification Edge Function (v8, share buttons, 30 Dec 2026)
//
// Called by the award_notification_trigger when an award is saved. Emails the agent via
// Postmark with a link to their award on kudos.agentbee.net.
// v8 (30 Dec 2026): passes linkedin_url, facebook_url and whatsapp_url for the template's share buttons.
// v7: names aggregator issuers (issuing_agent_id) as "<name> (agent aggregator)".
// Backup of v4: rollback/award-notification/index.ts in incident-report-widget.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const POSTMARK_API_TOKEN = Deno.env.get('POSTMARK_API_TOKEN')!;
const POSTMARK_TEMPLATE_ID = 46464153;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const BCC_ADDRESS = 'notifications@agentbee.net';
const KUDOS_SITE = 'https://kudos.agentbee.net';
const MAX_AGE_MS = 10 * 60 * 1000;

// Caller check (15 Nov 2026): only requests carrying the x-cron-secret header (from Vault) are accepted.
// Kill switch (SQL editor): select private.edge_auth_enforce(false);
async function callerAllowed(req: Request): Promise<boolean> {
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const { data, error } = await sb.rpc('edge_auth_check', { p_secret: req.headers.get('x-cron-secret') ?? '' });
  if (error) console.error('edge_auth_check failed:', error.message);
  return !error && data === true;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function makeAwardLive(awardId: string, url: string) {
  try {
    await fetch(`${KUDOS_SITE}/api/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ award_id: awardId }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    console.warn('Kudos refresh call failed (page will still load via fresh lookup):', e);
  }
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (res.ok) return true;
    } catch { /* retry */ }
    await sleep(2000);
  }
  return false;
}

Deno.serve(async (req) => {
  if (!(await callerAllowed(req))) return new Response('Unauthorised', { status: 401 });

  try {
    const payload = await req.json().catch(() => ({}));
    const { type, record } = payload ?? {};
    if (type !== 'INSERT' || !record?.id) {
      return new Response('Ignored', { status: 200 });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

    const { data: award } = await supabase
      .from('incidents')
      .select('id, agent_id, report_type, award_title, issuing_institution_id, notify_agent, created_at, reviewed_at, review_status, is_voided')
      .eq('id', record.id)
      .single();

    if (!award || award.report_type !== 'Awards & Recognition' || award.is_voided) {
      return new Response('Ignored: not an award', { status: 200 });
    }
    if (award.review_status && award.review_status !== 'approved') {
      return new Response('Ignored: award not approved yet', { status: 200 });
    }
    const publishedAt = award.reviewed_at || award.created_at;
    if (Date.now() - new Date(publishedAt).getTime() > MAX_AGE_MS) {
      return new Response('Ignored: not a newly saved award', { status: 200 });
    }
    if (award.notify_agent === false) {
      return new Response('Skipped: agent notification turned off', { status: 200 });
    }

    const { data: agent, error: agentError } = await supabase
      .from('agents')
      .select('id, agency_name, email, canonical_agent_id')
      .eq('id', award.agent_id)
      .single();

    if (agentError || !agent) {
      console.error('Agent lookup failed:', agentError);
      return new Response('Agent not found', { status: 200 });
    }

    let emailTarget = agent.email;
    let agentName = agent.agency_name;

    if (!emailTarget && agent.canonical_agent_id) {
      const { data: canonical } = await supabase
        .from('agents')
        .select('agency_name, email')
        .eq('id', agent.canonical_agent_id)
        .single();
      if (canonical?.email) emailTarget = canonical.email;
      if (canonical?.agency_name) agentName = canonical.agency_name;
    }

    if (!emailTarget) {
      console.warn(`No email for agent ${agent.id} - skipping notification`);
      return new Response('No email on file - skipped', { status: 200 });
    }

    let issuingInstitution = null;
    if (award.issuing_institution_id) {
      const { data: inst } = await supabase
        .from('institutions')
        .select('name')
        .eq('id', award.issuing_institution_id)
        .single();
      issuingInstitution = inst?.name ?? null;
    }

    const { data: pub } = await supabase
      .from('kudos_awards_public')
      .select('award_slug, agent_name, issuer_name, issuer_type')
      .eq('award_id', award.id)
      .single();
    // Aggregator issuers (e.g. upGrad GSP) are agents, not institutions; name them as such.
    if (pub?.issuer_type === 'aggregator' && pub.issuer_name) {
      issuingInstitution = `${pub.issuer_name} (agent aggregator)`;
    }
    const awardsUrl = pub?.award_slug ? `${KUDOS_SITE}/award/${pub.award_slug}` : `${KUDOS_SITE}/`;
    if (pub?.agent_name) agentName = pub.agent_name;

    const live = pub?.award_slug ? await makeAwardLive(award.id, awardsUrl) : false;
    if (!live) console.warn(`Award page not confirmed live before sending: ${awardsUrl}`);

    const awardTitle = award.award_title ?? 'Award & Recognition';
    const shareUrl = encodeURIComponent(awardsUrl);
    const shareText = encodeURIComponent(
      `${agentName} received ${awardTitle}${issuingInstitution ? ` from ${issuingInstitution}` : ''}: ${awardsUrl}`,
    );

    const postmarkRes = await fetch('https://api.postmarkapp.com/email/withTemplate', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': POSTMARK_API_TOKEN,
      },
      body: JSON.stringify({
        From: 'AgentBee <notifications@agentbee.net>',
        To: emailTarget,
        Bcc: BCC_ADDRESS,
        TemplateId: POSTMARK_TEMPLATE_ID,
        TemplateModel: {
          agent_name: agentName,
          award_title: awardTitle,
          issuing_institution: issuingInstitution ?? 'AgentBee',
          awards_url: awardsUrl,
          linkedin_url: `https://www.linkedin.com/sharing/share-offsite/?url=${shareUrl}`,
          facebook_url: `https://www.facebook.com/sharer/sharer.php?u=${shareUrl}`,
          whatsapp_url: `https://wa.me/?text=${shareText}`,
        },
        MessageStream: 'kudos-notifications-agents',
      }),
    });

    if (!postmarkRes.ok) {
      const err = await postmarkRes.text();
      console.error('Postmark error:', err);
      return new Response('Postmark send failed', { status: 500 });
    }

    console.log(`Award notification sent to ${emailTarget} (bcc: ${BCC_ADDRESS}) for ${agentName}: ${awardsUrl}`);
    return new Response('OK', { status: 200 });
  } catch (err) {
    console.error('Unexpected error:', err);
    return new Response('Internal error', { status: 500 });
  }
});
