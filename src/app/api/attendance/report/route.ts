import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { canManageAttendance } from '@/lib/roles';
import { loadOfficeHours, formatMinutes } from '@/lib/officeHours';

export const dynamic = 'force-dynamic';

import {cairoDay,validDay} from '@/lib/reportMetrics';
import { fetchAllRows } from '@/lib/supabase/fetchAllRows';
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
  return !!actor && actor.is_active !== false && canManageAttendance(actor.role);
}

export async function GET(request: Request) {
  const supabase = await createClient();
  const isAdmin = await requireAdminRole(supabase);
  if (!isAdmin) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const url = new URL(request.url);
  const from = url.searchParams.get('from') || cairoDay();
  const to = url.searchParams.get('to') || cairoDay();

  if(!validDay(from)||!validDay(to)||from>to)return NextResponse.json({error:'Invalid dates'},{status:400});
  const office = await loadOfficeHours(supabase);
  const OFFICE_START = office.start;
  const OFFICE_END = office.end;
  const OFFICE_TOLERANCE = formatMinutes(office.toleranceMinutes);

  const [usersRes, attendanceRes] = await Promise.all([
    supabase
      .from('user_profiles')
      .select('id, full_name, email, role, is_active, team_id')
      .order('full_name'),
    fetchAllRows((a,b)=>supabase.from('attendance')
      .select('user_id,attendance_date,check_in_time,check_out_time')
      .gte('attendance_date',from).lte('attendance_date',to).order('attendance_date').order('id').range(a,b)),
  ]);

  if (usersRes.error || attendanceRes.error) {
    return NextResponse.json({error:'Attendance unavailable'},{status:500});
  }

  return NextResponse.json({
    from,
    to,
    officeStart: OFFICE_START,
    officeEnd: OFFICE_END,
    tolerance: OFFICE_TOLERANCE,
    users: usersRes.data || [],
    attendance: attendanceRes.data || [],
  });
}
