import React, { useState, useEffect, lazy, Suspense } from 'react';
import { LanguageProvider } from './context/LanguageContext.jsx';
import { TaskProvider } from './context/TaskContext.jsx';
import { authService } from './services/supabase.js';
import ClientVoiceAgent from './pages/ClientVoiceAgent.jsx';

const Login = lazy(() => import('./pages/Login.jsx'));
const Dashboard = lazy(() => import('./pages/Dashboard.jsx'));
const Knowledge = lazy(() => import('./pages/Knowledge.jsx'));
const Organization = lazy(() => import('./pages/Organization.jsx'));
const Privacy = lazy(() => import('./pages/Privacy.jsx'));
const VoiceDialect = lazy(() => import('./pages/VoiceDialect.jsx'));

function RouteLoader() {
  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#F8FAFC',
        color: '#0D7C66',
        fontFamily: 'Cairo, Inter, sans-serif',
        fontWeight: 700,
        fontSize: '15px',
      }}
    >
      جاري التحميل...
    </div>
  );
}

export default function App() {
  const [currentPath, setCurrentPath] = useState(() => window.location.pathname || '/');

  useEffect(() => {
    const handlePopState = () => {
      setCurrentPath(window.location.pathname || '/');
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigate = (to) => {
    window.history.pushState({}, '', to);
    setCurrentPath(to);
    window.scrollTo(0, 0);
  };

  const requireAuth = (Component) => {
    if (!authService.isAuthenticated()) {
      return <Login onNavigate={navigate} />;
    }
    return Component;
  };

  const renderView = () => {
    switch (currentPath) {
      case '/login':
      case '/admin':
        return <Login onNavigate={navigate} />;
      case '/dashboard':
      case '/tasks':
        return requireAuth(<Dashboard onNavigate={navigate} />);
      case '/knowledge':
        return requireAuth(<Knowledge onNavigate={navigate} />);
      case '/organization':
        return requireAuth(<Organization onNavigate={navigate} />);
      case '/privacy':
        return requireAuth(<Privacy onNavigate={navigate} />);
      case '/voice':
      case '/voice-dialect':
        return requireAuth(<VoiceDialect onNavigate={navigate} />);
      case '/':
      default:
        return <ClientVoiceAgent onNavigate={navigate} />;
    }
  };

  return (
    <LanguageProvider>
      <TaskProvider>
        <div className="afiya-app-root">
          <Suspense fallback={<RouteLoader />}>{renderView()}</Suspense>
        </div>
      </TaskProvider>
    </LanguageProvider>
  );
}
