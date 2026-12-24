import { createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { Shell } from './app/Shell';
import { AdminPage } from './features/admin/AdminPage';
import { AccountPage } from './features/auth/AccountPage';
import { ChatPage } from './features/chat/ChatPage';
import { JoinPage } from './features/chat/JoinPage';
import { ProfilePage } from './features/chat/ProfilePage';
import { Converter } from './features/converter/Converter';
import { DashboardPage } from './features/dashboard/DashboardPage';
import { SettingsPage } from './features/settings/SettingsPage';

const rootRoute = createRootRoute({ component: Shell });
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: Converter });
/**
 * `?list=` picks the list beside the conversation. The open conversation is in the fragment (`#c=<id>`), which
 * browsers never send: neither the server's log nor the proxy in front of it sees which chat was opened.
 */
const chatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/chat',
  component: ChatPage,
  validateSearch: (s: Record<string, unknown>): { list?: 'contacts' | 'vault' } => (s['list'] === 'contacts' || s['list'] === 'vault' ? { list: s['list'] } : {}),
});
const accountRoute = createRoute({ getParentRoute: () => rootRoute, path: '/account', component: AccountPage });
const dashboardRoute = createRoute({ getParentRoute: () => rootRoute, path: '/dashboard', component: DashboardPage });
const adminRoute = createRoute({ getParentRoute: () => rootRoute, path: '/admin', component: AdminPage });
const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings', component: SettingsPage });
const joinRoute = createRoute({ getParentRoute: () => rootRoute, path: '/join/$code', component: JoinPage });
const profileRoute = createRoute({ getParentRoute: () => rootRoute, path: '/u/$handle', component: ProfilePage });

const routeTree = rootRoute.addChildren([indexRoute, chatRoute, accountRoute, dashboardRoute, adminRoute, settingsRoute, joinRoute, profileRoute]);

export const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
