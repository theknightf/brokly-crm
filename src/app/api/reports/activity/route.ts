import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { isAdminRole } from '@/lib/roles';

export const dynamic = 'force-dynamic';

import { cairoDay, validDay } from '@/lib/reportMetrics';

async function requireAdminRole(supabase: Awaited<ReturnType<typeof createClient>>) {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return false;
  const { data: actor } = await supabase
    .from('user_profiles')
    .select('role, is_active')
    .eq('id', user.id)
    .maybeSingle();
  return !!actor && actor.is_active !== false && isAdminRole(actor.role);
}

export async function GET(request: Request) {
  const supabase = await createClient();
  const isAdmin = await requireAdminRole(supabase);
  if (!isAdmin) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const url = new URL(request.url);
  const from = url.searchParams.get('from') || cairoDay();
  const to = url.searchParams.get('to') || from;
  if (!validDay(from) || !validDay(to) || from > to)
    return NextResponse.json({ error: 'Invalid dates' }, { status: 400 });
  const [usersRes, activityRes] = await Promise.all([
    supabase
      .from('user_profiles')
      .select('id, full_name, email, role, is_active')
      .order('full_name'),
    supabase.rpc('report_activity_hours', { p_from: from, p_to: to }),
  ]);

  if (usersRes.error || activityRes.error) {
    return NextResponse.json({ error: 'Activity unavailable' }, { status: 500 });
  }

  return NextResponse.json({
    from,
    to,
    users: usersRes.data || [],
    activity: activityRes.data || [],
  });
}
