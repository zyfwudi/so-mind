import React from 'react';
import ReactDOM from 'react-dom/client';
import { Navigate, RouterProvider, createBrowserRouter, useParams } from 'react-router-dom';
import { AppShell } from './app/AppShell';
import { FeedbackProvider } from './components/ui/feedback';
import { ChainEditor } from './pages/ChainEditor';
import { Chains } from './pages/Chains';
import { Conversations } from './pages/Conversations';
import { Graph } from './pages/Graph';
import { Memories } from './pages/Memories';
import { Overview } from './pages/Overview';
import { RecallPlayground } from './pages/RecallPlayground';
import { Executors } from './pages/sched/Executors';
import { Inbox } from './pages/sched/Inbox';
import { Members } from './pages/sched/Members';
import { Tasks } from './pages/sched/Tasks';
import { Todos } from './pages/sched/Todos';
import { Settings } from './pages/Settings';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/shineout.css';
import './styles/base.css';
import './styles/components.css';
import './styles/shell.css';
import './styles/pages.css';
import './styles/notes.css';
import './styles/conversations.css';
import './styles/chains.css';
import './styles/playground.css';
import './styles/sched.css';

/** Old `/memories/:id` links keep working. */
function LegacyMemoriesRedirect() {
  const { id } = useParams();
  return <Navigate to={id ? `/notes/${encodeURIComponent(id)}` : '/notes'} replace />;
}

const router = createBrowserRouter([
  {
    path: '/',
    element: <AppShell />,
    children: [
      { index: true, element: <Navigate to="/overview" replace /> },
      { path: 'overview', element: <Overview /> },
      { path: 'conversations/:id?', element: <Conversations /> },
      { path: 'sources', element: <Navigate to="/knowledge" replace /> },
      { path: 'settings', element: <Settings /> },
      { path: 'memories/:id?', element: <LegacyMemoriesRedirect /> },
      { path: 'notes/:id?', element: <Memories key="notes" page="notes" /> },
      { path: 'knowledge/:id?', element: <Memories key="knowledge" page="knowledge" /> },
      { path: 'graph', element: <Graph /> },
      { path: 'chains', element: <Chains /> },
      { path: 'chains/:id', element: <ChainEditor /> },
      { path: 'playground', element: <RecallPlayground /> },
      { path: 'inbox', element: <Inbox /> },
      { path: 'todos/:id?', element: <Todos /> },
      { path: 'tasks', element: <Tasks /> },
      { path: 'executors', element: <Executors /> },
      { path: 'people', element: <Members /> },
    ],
  },
]);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <FeedbackProvider>
      <RouterProvider router={router} />
    </FeedbackProvider>
  </React.StrictMode>,
);
