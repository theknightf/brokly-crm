import { Suspense } from 'react';
import AppLayout from '@/components/AppLayout';
import SalesPerformanceScreen from './SalesPerformanceScreen';

export default function SalesPerformancePage() {
  return (
    <AppLayout>
      {/* Suspense: the screen keeps its range / sort / open drill-down in the URL (useSearchParams). */}
      <Suspense fallback={null}>
        <SalesPerformanceScreen />
      </Suspense>
    </AppLayout>
  );
}
