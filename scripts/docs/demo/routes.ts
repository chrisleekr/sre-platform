/**
 * The only hand-kept part of the demo. The replay fails if a key here stops being a route, so this
 * list cannot outlive the routes it describes.
 */

const SIGNED_IN = 'the demo always starts signed in to one active workspace';

/** Routes the demo deliberately does not show. */
export const EXCLUDED: Record<string, string> = {
  '/': `public landing page; ${SIGNED_IN}`,
  '/sign-in': `public landing page; ${SIGNED_IN}`,
  '/login': `sign-in form; ${SIGNED_IN}`,
  '/:slug': `workspace sign-in page; ${SIGNED_IN}`,
  '/auth/callback': 'identity provider redirect target',
  '/auth/verify-email': 'email verification link target',
  '/w/select': `workspace chooser; ${SIGNED_IN}`,
  '/get-started': `new-workspace onboarding; ${SIGNED_IN}`,
  '/get-started/*': `new-workspace onboarding; ${SIGNED_IN}`,
  '/workspace-suspended': `workspace access state; ${SIGNED_IN}`,
  '/workspace-deleting': `workspace access state; ${SIGNED_IN}`,
  '/workspace-removed': `workspace access state; ${SIGNED_IN}`,
  '/workspace-directory-unverified': `workspace access state; ${SIGNED_IN}`,
  '/workspace-directory-required': `workspace access state; ${SIGNED_IN}`,
  '/incidents/:id': 'legacy redirect to /w/incidents/:id',
  '/w/settings/domains/:id':
    'linked only from the onboarding checklist, which the demo workspace has completed',
};

/**
 * Routes allowed to show the dashboard's empty, error or access state in the demo. Every other page
 * must show seeded data, so a feature without seed data fails the demo instead of shipping empty.
 */
export const EMPTY_ALLOWED: Record<string, string> = {};

/** Routes no link reaches, so the crawl visits them directly. */
export const ALSO_VISIT: Record<string, string> = {
  '/w/notifications': 'opened from the notification button, not a link',
};
