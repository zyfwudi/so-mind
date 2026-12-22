interface PageProps {
  title: string;
  subtitle?: string;
  moat?: boolean;
  children?: React.ReactNode;
}

// Shared page frame. Pages are stubs for now — backend entry not wired yet.
export function Page({ title, subtitle, moat, children }: PageProps) {
  return (
    <section className="page pg-page">
      <header className="page-head">
        <h1>
          {title}
          {moat ? <span className="moat-badge">moat</span> : null}
        </h1>
        {subtitle ? <p className="page-sub">{subtitle}</p> : null}
      </header>
      <div className="page-body">
        {children ?? <div className="empty">Backend entry not wired yet — placeholder.</div>}
      </div>
    </section>
  );
}
