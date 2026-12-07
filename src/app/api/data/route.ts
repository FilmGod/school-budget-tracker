import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import initialData from '@/data/initialData.json';
import { DatabaseSchema, Activity, ActivityReport, FiscalYear, Project, ProjectDocument } from '@/lib/types';
import { supabase } from '@/lib/supabase';
import { GOOGLE_SHEETS_WEBAPP_URL, syncActivityExpensesToSheet } from '@/lib/sheetSync';
import { getSessionRole, guardRequest } from '@/lib/auth';
import { sortActivities, sortProjects } from '@/lib/sortOrder';

export const dynamic = 'force-dynamic';

const localDbPath = path.join(process.cwd(), 'src', 'data', 'db.json');

function getLocalDB(): DatabaseSchema {
  try {
    if (fs.existsSync(localDbPath)) {
      return JSON.parse(fs.readFileSync(localDbPath, 'utf-8'));
    }
  } catch (e) {
    // Ignore in read-only / serverless environment
  }
  return initialData as DatabaseSchema;
}

function saveLocalDB(data: DatabaseSchema) {
  try {
    fs.writeFileSync(localDbPath, JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) {
    // Expected in Vercel serverless environment
  }
}

async function loadActivityById(activityId: string): Promise<Activity | null> {
  const { data: actRow } = await supabase.from('activities').select('data').eq('id', activityId).single();
  if (actRow?.data) return actRow.data as Activity;
  const ldb = getLocalDB();
  return (ldb.activities || []).find(a => a.id === activityId) || null;
}

async function persistAndSyncExpenseActivity(act: Activity): Promise<{ act: Activity; sheetSynced: boolean }> {
  act.expenses = (act.expenses || []).map((e, i) => ({ ...e, index: i + 1 }));
  act.usedAmount = act.expenses.reduce((sum, e) => sum + (e.amount || 0) - (e.refund || 0), 0);
  act.remainingAmount = act.allocatedAmount - act.usedAmount;
  act.status =
    act.remainingAmount <= 0 && act.allocatedAmount > 0
      ? 'completed'
      : act.usedAmount > 0
      ? 'in_progress'
      : 'approved';

  await supabase.from('activities').upsert({ id: act.id, data: act });
  try {
    const ldb = getLocalDB();
    const existingIdx = (ldb.activities || []).findIndex(a => a.id === act.id);
    if (existingIdx >= 0) ldb.activities[existingIdx] = act;
    saveLocalDB(ldb);
  } catch {}

  const sheetSynced = await syncActivityExpensesToSheet(act);
  return { act, sheetSynced };
}

export async function GET(req: NextRequest) {
  const denied = await guardRequest(req, ['admin', 'teacher', 'demo']);
  if (denied) return denied;

  const role = await getSessionRole(req);
  if (role === 'demo') {
    const base = initialData as DatabaseSchema;
    const projects = sortProjects(base.projects || []);
    const activities = sortActivities(base.activities || [], projects);
    return NextResponse.json({
      ...base,
      projects,
      activities
    });
  }

  try {
    const [fyRes, deptRes, projRes, actRes, repRes, docRes] = await Promise.all([
      supabase.from('fiscal_years').select('data').order('id'),
      supabase.from('departments').select('data'),
      supabase.from('projects').select('data'),
      supabase.from('activities').select('data'),
      supabase.from('reports').select('data'),
      supabase.from('documents').select('data')
    ]);

    // If Supabase returned data, format it
    if (actRes.data && actRes.data.length > 0) {
      const projects = sortProjects((projRes.data || []).map((r: any) => r.data as Project));
      const activities = sortActivities(
        (actRes.data || []).map((r: any) => r.data as Activity),
        projects
      );
      const db: DatabaseSchema = {
        fiscalYears: (fyRes.data || []).map((r: any) => r.data as FiscalYear),
        departments: (deptRes.data || []).map((r: any) => r.data),
        projects,
        activities,
        reports: (repRes.data || []).map((r: any) => r.data as ActivityReport),
        documents: (docRes.data || []).map((r: any) => r.data as ProjectDocument)
      };

      // Also keep departments if empty
      if (db.departments.length === 0) {
        db.departments = initialData.departments as any;
      }
      return NextResponse.json(db);
    }
  } catch (err) {
    console.error('Error querying Supabase in GET /api/data:', err);
  }

  // Fallback to local
  return NextResponse.json(getLocalDB());
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action, payload } = body;

    // --- authorization -------------------------------------------------
    const role = await getSessionRole(req);
    if (!role) {
      return NextResponse.json(
        { success: false, error: 'กรุณาเข้าสู่ระบบใหม่' },
        { status: 401 }
      );
    }
    if (role === 'demo') {
      return NextResponse.json(
        { success: false, error: 'โหมดแสดงผลงาน (Demo) สำหรับดูข้อมูลเท่านั้น ไม่สามารถบันทึกหรือแก้ไขข้อมูลได้' },
        { status: 403 }
      );
    }
    // ครูทั่วไปทำได้เฉพาะการรายงานผลและบันทึกค่าใช้จ่าย
    const TEACHER_ACTIONS = new Set(['SAVE_REPORT', 'RECORD_EXPENSE', 'UPDATE_EXPENSE']);
    if (role !== 'admin' && !TEACHER_ACTIONS.has(action)) {
      return NextResponse.json(
        { success: false, error: 'ไม่มีสิทธิ์ดำเนินการนี้ (ต้องเป็นผู้ดูแลระบบ)' },
        { status: 403 }
      );
    }
    // -------------------------------------------------------------------

    switch (action) {
      case 'SET_FULL_DB': {
        // Write to the local file AND to Supabase, so the two stores never drift
        const full = payload as DatabaseSchema;
        saveLocalDB(full);

        const tasks: PromiseLike<unknown>[] = [];
        for (const fy of full.fiscalYears || []) {
          tasks.push(supabase.from('fiscal_years').upsert({ id: fy.id, data: fy }));
        }
        for (const dept of full.departments || []) {
          tasks.push(supabase.from('departments').upsert({ id: (dept as any).id, data: dept }));
        }
        for (const project of full.projects || []) {
          tasks.push(supabase.from('projects').upsert({ id: project.id, data: project }));
        }
        for (const activity of full.activities || []) {
          tasks.push(supabase.from('activities').upsert({ id: activity.id, data: activity }));
        }
        for (const report of full.reports || []) {
          tasks.push(supabase.from('reports').upsert({ id: report.id, data: report }));
        }
        for (const doc of full.documents || []) {
          tasks.push(supabase.from('documents').upsert({ id: doc.id, data: doc }));
        }
        await Promise.all(tasks);

        return NextResponse.json({ success: true, data: full });
      }

      case 'ADD_FISCAL_YEAR': {
        await supabase.from('fiscal_years').upsert({ id: payload.id, data: payload });
        return NextResponse.json({ success: true, data: payload });
      }

      case 'SAVE_ACTIVITY': {
        await supabase.from('activities').upsert({ id: payload.id, data: payload });
        
        // Also sync to local DB fallback
        try {
          const ldb = getLocalDB();
          const existingIdx = ldb.activities.findIndex(a => a.id === payload.id);
          if (existingIdx >= 0) {
            ldb.activities[existingIdx] = payload;
          } else {
            ldb.activities.push(payload);
          }
          saveLocalDB(ldb);
        } catch (e) {
          console.error('Error saving activity to local DB:', e);
        }

        // Forward to Google Sheets Web App if configured
        if (GOOGLE_SHEETS_WEBAPP_URL) {
          try {
            await fetch(GOOGLE_SHEETS_WEBAPP_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'ADD_ACTIVITY', data: payload }),
              redirect: 'follow',
              signal: AbortSignal.timeout(8000)
            });
          } catch (err) {
            console.error('Error forwarding activity to Google Sheets:', err);
          }
        }
        return NextResponse.json({ success: true, data: payload });
      }

      case 'DELETE_ACTIVITY': {
        await supabase.from('activities').delete().eq('id', payload.id);
        try {
          const ldb = getLocalDB();
          ldb.activities = ldb.activities.filter(a => a.id !== payload.id);
          saveLocalDB(ldb);
        } catch (e) {
          console.error('Error deleting activity from local DB:', e);
        }
        return NextResponse.json({ success: true, data: { id: payload.id } });
      }

      case 'ADD_PROJECT': {
        await supabase.from('projects').upsert({ id: payload.id, data: payload });
        try {
          const ldb = getLocalDB();
          const existingIdx = (ldb.projects || []).findIndex(p => p.id === payload.id);
          if (existingIdx >= 0) {
            ldb.projects[existingIdx] = payload;
          } else {
            if (!ldb.projects) ldb.projects = [];
            ldb.projects.push(payload);
          }
          saveLocalDB(ldb);
        } catch (e) {
          console.error('Error saving project to local DB:', e);
        }
        return NextResponse.json({ success: true, data: payload });
      }

      case 'DELETE_PROJECT': {
        await supabase.from('projects').delete().eq('id', payload.id);
        try {
          const ldb = getLocalDB();
          ldb.projects = (ldb.projects || []).filter(p => p.id !== payload.id);
          saveLocalDB(ldb);
        } catch (e) {
          console.error('Error deleting project from local DB:', e);
        }
        return NextResponse.json({ success: true, data: { id: payload.id } });
      }

      case 'RECORD_EXPENSE': {
        const { activityId, expense } = payload;
        const act = await loadActivityById(activityId);
        if (!act) return NextResponse.json({ error: 'Activity not found' }, { status: 404 });

        if (!act.expenses) act.expenses = [];
        act.expenses.push(expense);
        const result = await persistAndSyncExpenseActivity(act);
        return NextResponse.json({ success: true, data: result.act, sheetSynced: result.sheetSynced });
      }

      case 'UPDATE_EXPENSE': {
        const { activityId, expense } = payload;
        const act = await loadActivityById(activityId);
        if (!act) return NextResponse.json({ error: 'Activity not found' }, { status: 404 });

        if (!act.expenses) act.expenses = [];
        const idx = act.expenses.findIndex(e => e.id === expense.id || (expense.index && e.index === expense.index));
        if (idx >= 0) {
          act.expenses[idx] = { ...act.expenses[idx], ...expense };
        } else if (act.expenses.length > 0) {
          act.expenses[0] = { ...act.expenses[0], ...expense };
        } else {
          act.expenses.push(expense);
        }
        const result = await persistAndSyncExpenseActivity(act);
        return NextResponse.json({ success: true, data: result.act, sheetSynced: result.sheetSynced });
      }

      case 'DELETE_EXPENSE': {
        const { activityId, expenseId } = payload;
        const act = await loadActivityById(activityId);
        if (!act) return NextResponse.json({ error: 'Activity not found' }, { status: 404 });

        act.expenses = (act.expenses || []).filter(e => e.id !== expenseId);
        const result = await persistAndSyncExpenseActivity(act);
        return NextResponse.json({ success: true, data: result.act, sheetSynced: result.sheetSynced });
      }

      case 'SAVE_REPORT': {
        const { error } = await supabase.from('reports').upsert({ id: payload.id, data: payload });
        if (error) {
          console.error('Supabase SAVE_REPORT error:', error);
        }
        try {
          const ldb = getLocalDB();
          if (!ldb.reports) ldb.reports = [];
          const existingIdx = ldb.reports.findIndex(r => r.id === payload.id);
          if (existingIdx >= 0) {
            ldb.reports[existingIdx] = payload;
          } else {
            ldb.reports.push(payload);
          }
          saveLocalDB(ldb);
        } catch (e) {
          console.error('Error saving report to local DB:', e);
        }
        return NextResponse.json({ success: true, data: payload });
      }

      case 'DELETE_REPORT': {
        const { error } = await supabase.from('reports').delete().eq('id', payload.id);
        if (error) {
          console.error('Supabase DELETE_REPORT error:', error);
        }
        try {
          const ldb = getLocalDB();
          ldb.reports = (ldb.reports || []).filter(r => r.id !== payload.id);
          saveLocalDB(ldb);
        } catch (e) {
          console.error('Error deleting report from local DB:', e);
        }
        return NextResponse.json({ success: true, data: { id: payload.id } });
      }

      case 'SAVE_DOCUMENT': {
        await supabase.from('documents').upsert({ id: payload.id, data: payload });
        return NextResponse.json({ success: true, data: payload });
      }

      case 'DELETE_DOCUMENT': {
        await supabase.from('documents').delete().eq('id', payload.id);
        return NextResponse.json({ success: true, data: { id: payload.id } });
      }

      case 'RESET_DB': {
        // Re-seed all initial data to Supabase
        for (const fy of initialData.fiscalYears || []) {
          await supabase.from('fiscal_years').upsert({ id: fy.id, data: fy });
        }
        for (const d of initialData.departments || []) {
          await supabase.from('departments').upsert({ id: d.id, data: d });
        }
        for (const p of initialData.projects || []) {
          await supabase.from('projects').upsert({ id: p.id, data: p });
        }
        for (const a of initialData.activities || []) {
          await supabase.from('activities').upsert({ id: a.id, data: a });
        }
        for (const r of initialData.reports || []) {
          await supabase.from('reports').upsert({ id: r.id, data: r });
        }
        for (const doc of ((initialData as DatabaseSchema).documents || [])) {
          await supabase.from('documents').upsert({ id: doc.id, data: doc });
        }
        return NextResponse.json({ success: true, data: initialData });
      }

      default:
        return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    }
  } catch (error: any) {
    console.error('API error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
