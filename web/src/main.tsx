import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { boot, live } from './api.ts';
import './styles.css';
import { initTheme } from './theme.ts';

initTheme();

const root = createRoot(document.getElementById('root')!);

boot()
  .then(() => {
    live.connect();
    root.render(
      <ErrorBoundary label="Fábrica Agêntica">
        <App />
      </ErrorBoundary>,
    );
  })
  .catch((err) => {
    root.render(
      <div className="fatal">
        <h1>🏭 Fábrica Agêntica</h1>
        <p>{String(err.message ?? err)}</p>
        <p>
          Confira se o servidor está rodando: <code>npm start</code>
        </p>
      </div>,
    );
  });
