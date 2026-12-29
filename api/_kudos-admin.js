import { verifySession } from './auth.js';
import { SUPABASE_URL } from './_kudos.js';

// Role for a request: the passphrase session (x-session), or an admin signed in at
// kudos.agentbee.net/admin (x-kudos-admin: their Supabase access token, passed on by the
// Kudos site's server). The database function kudos_is_admin() decides who is an admin.
// Env: ADMIN_PASSPHRASE, SUPABASE_ANON_KEY.
export async function requestRole(req) {
  const role = verifySession(req.headers['x-session'], process.env.ADMIN_PASSPHRASE);
  if (role) return role;
  const token = req.headers['x-kudos-admin'];
  const anon = process.env.SUPABASE_ANON_KEY;
  if (!token || !anon) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/kudos_is_admin`, {
      method: 'POST',
      headers: { apikey: anon, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    return res.ok && (await res.json()) === true ? 'admin' : null;
  } catch {
    return null;
  }
}
