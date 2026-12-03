import { useNavigate } from '@tanstack/react-router';

import { ApplicationPage, DevelopersHome, type ApplicationTab } from '../components/developers.js';
import { applicationRoute } from '../router.js';

/** `/developers`: your applications (docs/07, 0.0.25). */
export function Developers() {
  return <DevelopersHome />;
}

/** `/developers/:applicationId?tab=…`: an application, on the chosen tab (General by default). */
export function DeveloperApplication() {
  const { applicationId } = applicationRoute.useParams();
  const { tab } = applicationRoute.useSearch();
  const navigate = useNavigate();
  return (
    <ApplicationPage
      key={applicationId}
      applicationId={applicationId}
      tab={tab ?? 'general'}
      onTab={(next: ApplicationTab) => {
        void navigate({
          to: '/developers/$applicationId',
          params: { applicationId },
          search: next === 'general' ? {} : { tab: next },
          replace: true,
        });
      }}
    />
  );
}
