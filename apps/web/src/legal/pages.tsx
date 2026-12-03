/**
 * The legal pages of this installation. Klang Cloud's terms and privacy policy aren't part of
 * this repository: they describe Klang Cloud's service, not yours. The operator of an
 * installation writes their own and answers for them.
 */
function NotPublished() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-xl items-center bg-surface-ground p-6 text-pretty">
      <p>
        This installation hasn&apos;t published this document. Ask whoever runs it for their terms
        and privacy policy.
      </p>
    </main>
  );
}

export function PrivacyPolicy() {
  return <NotPublished />;
}

export function TermsOfService() {
  return <NotPublished />;
}

export function DeveloperTerms() {
  return <NotPublished />;
}
