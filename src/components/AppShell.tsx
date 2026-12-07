'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useApp } from '@/context/AppContext';

/**
 * Offsets the page content for the fixed sidebar, but only on screens that
 * actually render the sidebar (everywhere except /login).
 */
export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { isDemo } = useApp();
  const showSidebar = pathname !== '/login';

  return (
    <div
      className={`flex min-h-screen flex-col print:pl-0 ${
        showSidebar ? 'lg:pl-[248px]' : ''
      }`}
    >
      {showSidebar && isDemo && (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200 print:hidden">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2">
            <span>
              โหมดแสดงผลงานสำหรับผู้ประเมิน (Demo — ดูข้อมูลและทดลองพรีวิว/ส่งออกรายงานได้ทันที ไม่กระทบข้อมูลจริง)
            </span>
            <Link href="/login" className="font-semibold underline hover:text-amber-700 dark:hover:text-amber-100">
              เข้าสู่ระบบจริง
            </Link>
          </div>
        </div>
      )}
      {children}
    </div>
  );
}
