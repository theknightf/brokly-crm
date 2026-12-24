'use client';
import React, { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { usePathname, useRouter } from 'next/navigation';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import Sidebar from './Sidebar';
import Topbar from './Topbar';
import MobileBottomNav from './MobileBottomNav';
import QuickActions from './QuickActions';
import HolidayBanner from './HolidayBanner';
import DeductionAlertProvider from './DeductionAlertProvider';
// The assistant (chat SDK, voice) is only needed once someone opens it, so it is loaded after the page is interactive.
const AssistantChatWidget = dynamic(() => import('./assistant/AssistantChatWidget'), { ssr: false });
import { useLanguage } from '@/contexts/LanguageContext';
import { useResumeKey } from '@/hooks/useResumeKey';
import { usePwaAgentRestriction, isPwaAgentAllowedPath, PWA_AGENT_HOME } from '@/hooks/usePwaAgentRestriction';
import { useAuth } from '@/contexts/AuthContext';
import { isItRole, isOfficeGirlRole } from '@/lib/roles';

interface AppLayoutProps {
  children: React.ReactNode;
  /** Let the page content fill the viewport height (list screens). sm+ only. */
  fill?: boolean;
}

export default function AppLayout({ children, fill = false }: AppLayoutProps) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const { lang, t } = useLanguage();
  const isDashboard = pathname === '/';
  const resumeKey = useResumeKey(pathname || '/');

  // Installed app + plain sales agent: only Leads and Follow-ups (same as the phone app).
  const pwaAgent = usePwaAgentRestriction();
  useEffect(() => {
    if (pwaAgent && !isPwaAgentAllowedPath(pathname || '')) router.replace(PWA_AGENT_HOME);
  }, [pwaAgent, pathname, router]);

  // IT staff only get the IT console (and Settings); lead data pages are not theirs.
  const { profile: itProfile } = useAuth();
  const itOnly = isItRole(itProfile?.role);
  // The office girl only logs the team's attendance.
  const officeOnly = isOfficeGirlRole(itProfile?.role);
  useEffect(() => {
    if (officeOnly && !((pathname || '').startsWith('/attendance') || (pathname || '').startsWith('/settings'))) router.replace('/attendance');
  }, [officeOnly, pathname, router]);
  useEffect(() => {
    if (itOnly && !(pathname === '/it' || (pathname || '').startsWith('/settings'))) router.replace('/it');
  }, [itOnly, pathname, router]);

  const goBack = () => {
    if (window.history.length > 1) router.back();
    else router.push('/');
  };

  return (
    <div className={`pwa-shell flex min-h-screen bg-background overflow-hidden supports-[height:100dvh]:h-[100dvh] ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      {/* Mobile overlay */}
      {mobileSidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-foreground/20 backdrop-blur-sm lg:hidden"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <Sidebar
        collapsed={sidebarCollapsed}
        mobileOpen={mobileSidebarOpen}
        onMobileClose={() => setMobileSidebarOpen(false)}
      />

      {/* Main area */}
      <div
        className="flex flex-col flex-1 min-w-0 transition-all duration-300"
        style={{ marginLeft: 0 }}
      >
        <Topbar
          onToggleSidebar={() => setSidebarCollapsed((c) => !c)}
          onMobileMenuOpen={() => setMobileSidebarOpen(true)}
          sidebarCollapsed={sidebarCollapsed}
        />
        <main className={`flex-1 overscroll-contain ${fill ? 'overflow-y-auto overflow-x-hidden' : 'overflow-y-auto'}`}>
          <div
            className={`pwa-content max-w-screen-2xl mx-auto px-6 lg:px-8 xl:px-10 py-6 pb-32 lg:pb-6 ${fill ? 'sm:w-full sm:!max-w-none sm:!pt-4' : ''}`}
            style={{ paddingBottom: 'max(8rem, calc(7rem + env(safe-area-inset-bottom)))' }}
          >
            {!isDashboard && (
              <button
                type="button"
                onClick={goBack}
                className={`${fill ? 'sm:hidden ' : ''}mb-4 inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold text-muted-foreground transition-all hover:bg-muted hover:text-foreground active:scale-95`}
                aria-label={t('common.back')}
              >
                {lang === 'ar' ? <ArrowRight size={15} /> : <ArrowLeft size={15} />}
                {t('common.back')}
              </button>
            )}
            {isDashboard && <HolidayBanner className="mb-6" />}
            <React.Fragment key={resumeKey}>{children}</React.Fragment>
          </div>
        </main>
      </div>

      {/* Mobile bottom navigation (small screens only) */}
      <MobileBottomNav onOpenMenu={() => setMobileSidebarOpen(true)} />

      {/* Global quick actions launcher */}
      <QuickActions />
      {/* Instant deduction dispatcher (spec 4.B) */}
      <DeductionAlertProvider />
      {/* AI Assistant for sales agents */}
      <AssistantChatWidget />
    </div>
  );
}
