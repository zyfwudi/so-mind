import {
  Bot,
  Brain,
  CheckSquare2,
  FlaskConical,
  Inbox,
  ListChecks,
  LayoutDashboard,
  Library,
  type LucideIcon,
  MessagesSquare,
  Network,
  Moon,
  NotebookPen,
  Settings,
  Sun,
  Users,
  Workflow,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { api } from '../api/client';
import { PreviewBanner } from '../components/PreviewBanner';
import { ViewerMenu } from '../components/ViewerMenu';
import { useTheme } from '../lib/theme';
import { Tip } from '../components/ui/tip';

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
}

const ITEMS: NavItem[] = [
  { to: '/overview', label: 'Overview', icon: LayoutDashboard },
  { to: '/notes', label: 'Notes', icon: NotebookPen },
  { to: '/knowledge', label: 'Knowledge', icon: Library },
  { to: '/graph', label: 'Graph', icon: Network },
  { to: '/chains', label: 'Chains', icon: Workflow },
  { to: '/conversations', label: 'Conversations', icon: MessagesSquare },
  { to: '/playground', label: 'Recall lab', icon: FlaskConical },
];

/** The task and scheduling line: a separate product area, set apart from the memory line. */
const TASK_ITEMS: NavItem[] = [
  { to: '/inbox', label: 'Inbox', icon: Inbox },
  { to: '/todos', label: 'My todos', icon: CheckSquare2 },
  { to: '/tasks', label: 'Tasks', icon: ListChecks },
  { to: '/executors', label: 'Digital employees', icon: Bot },
  { to: '/people', label: 'People', icon: Users },
];

type Link = 'checking' | 'ok' | 'degraded' | 'down';

/** Polls the status endpoint so the footer dot reflects the real backend state. */
function useConnection(): Link {
  const [link, setLink] = useState<Link>('checking');
  useEffect(() => {
    let live = true;
    const tick = async () => {
      try {
        const status = await api.playgroundStatus();
        if (live) setLink(status.vectorDegraded ? 'degraded' : 'ok');
      } catch {
        if (live) setLink('down');
      }
    };
    void tick();
    const t = setInterval(tick, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  return link;
}

const LINK_TEXT: Record<Link, string> = {
  checking: 'Connecting…',
  ok: 'Connected',
  degraded: 'Vector arm degraded',
  down: 'Server unreachable',
};

/** Icon-only rail: the label lives in the tooltip and aria-label. */
export function AppShell() {
  const [theme, toggleTheme] = useTheme();
  const link = useConnection();
  const nextTheme = theme === 'dark' ? 'light' : 'dark';

  return (
    <div className="shell">
      <aside className="nav" aria-label="Primary">
        <Tip tip={'SoMind'}>
          <span className="brand-mark">
            <Brain size={18} strokeWidth={1.75} aria-hidden />
          </span>
        </Tip>

        <nav className="nav-items">
          {ITEMS.map(({ to, label, icon: Icon }) => (
            <Tip key={to} tip={label}>
              <NavLink
                to={to}
                aria-label={label}
                className={({ isActive }) => (isActive ? 'nav-item active' : 'nav-item')}
              >
                <Icon size={18} strokeWidth={1.75} aria-hidden />
              </NavLink>
            </Tip>
          ))}
          <hr className="nav-divider" aria-hidden />
          {TASK_ITEMS.map(({ to, label, icon: Icon }) => (
            <Tip key={to} tip={label}>
              <NavLink
                to={to}
                aria-label={label}
                className={({ isActive }) => (isActive ? 'nav-item active' : 'nav-item')}
              >
                <Icon size={18} strokeWidth={1.75} aria-hidden />
              </NavLink>
            </Tip>
          ))}
        </nav>

        <div className="nav-foot">
          <ViewerMenu />
          <Tip tip={LINK_TEXT[link]}>
            <div className={`conn conn-${link}`} role="status">
              <span className="conn-dot" />
            </div>
          </Tip>
          <Tip tip={`Switch to ${nextTheme} theme`}>
            <button
              type="button"
              className="nav-item"
              aria-label={`Switch to ${nextTheme} theme`}
              onClick={toggleTheme}
            >
              {theme === 'dark' ? (
                <Sun size={18} strokeWidth={1.75} aria-hidden />
              ) : (
                <Moon size={18} strokeWidth={1.75} aria-hidden />
              )}
            </button>
          </Tip>
          <Tip tip={'Settings'}>
            <NavLink
              to="/settings"
              aria-label="Settings"
              className={({ isActive }) => (isActive ? 'nav-item active' : 'nav-item')}
            >
              <Settings size={18} strokeWidth={1.75} aria-hidden />
            </NavLink>
          </Tip>
        </div>
      </aside>
      <div className="stage">
        <PreviewBanner />
        <main className="content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
