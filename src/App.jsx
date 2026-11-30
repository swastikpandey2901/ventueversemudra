import { useEffect, useRef } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import Navbar from './components/Navbar';
import LandingPage from './pages/LandingPage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import MarketPage from './pages/MarketPage';
import CompanyPage from './pages/CompanyPage';
import PortfolioPage from './pages/PortfolioPage';
import LeaderboardPage from './pages/LeaderboardPage';
import NewsPage from './pages/NewsPage';
import AdminPage from './pages/AdminPage';
import FinancePage from './pages/FinancePage';
import { runAutonomousCycleIfNeeded } from './engine/priceEngine';
import { checkAutonomousNewsDropIfNeeded } from './engine/newsEngine';
import { checkAndExecuteLimitOrders, getUserLimits } from './engine/limitOrderEngine';
import { getAllStocks, getCachedStocks, autoProcessMaturedSavings, subscribeEvent } from './supabase/api';
import NameSetupModal from './components/NameSetupModal';

const ProtectedRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return <div className="flex items-center justify-center h-64 text-mudra-muted">Loading...</div>;
  return user ? children : <Navigate to="/login" />;
};

const AdminRoute = ({ children }) => {
  const { user, userData, loading } = useAuth();
  if (loading) return <div className="flex items-center justify-center h-64 text-mudra-muted">Loading...</div>;
  if (!user) return <Navigate to="/login" />;
  if (userData?.role !== 'admin') return <Navigate to="/market" />;
  return children;
};

const AppRoutes = () => {
  const { user, userData, refreshUserData } = useAuth();
  const isMarketOpenRef = useRef(false);

  useEffect(() => {
    const unsub = subscribeEvent((cfg) => {
      if (!cfg) return;
      const wasOpen = isMarketOpenRef.current;
      isMarketOpenRef.current = Boolean(cfg.isOpen);
      // When Admin turns the market ON, trigger an immediate tick right away
      if (!wasOpen && cfg.isOpen) {
        runAutonomousCycleIfNeeded();
      }
    });
    return () => unsub?.();
  }, []);

  useEffect(() => {
    // Market, News, Limit Orders & FD Maturity: Autonomous background heartbeat every 10s
    const runHeartbeat = async () => {
      if (isMarketOpenRef.current) {
        runAutonomousCycleIfNeeded();
        checkAutonomousNewsDropIfNeeded();
      }

      const currentUserId = user?.id || user?.uid;
      if (currentUserId) {
        if (isMarketOpenRef.current) {
          const limits = getUserLimits(currentUserId);
          if (Object.keys(limits).length > 0) {
            const cached = getCachedStocks();
            const stocks = cached.length > 0 ? cached : await getAllStocks();
            checkAndExecuteLimitOrders(stocks, currentUserId, userData?.name);
          }
        }

        // Auto-credit any matured Fixed Deposits / Savings back to user's cash account
        const paid = await autoProcessMaturedSavings(currentUserId);
        if (paid && paid.length > 0) {
          refreshUserData?.();
        }
      }
    };

    runHeartbeat();
    const interval = setInterval(runHeartbeat, 10000);
    return () => clearInterval(interval);
  }, [user, userData?.name]);

  return (
    <>
      <Navbar />
      <NameSetupModal />
      <main>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<Navigate to="/login" replace />} />
        <Route path="/leaderboard" element={<LeaderboardPage />} />
        <Route path="/news" element={<NewsPage />} />
        <Route path="/market" element={<ProtectedRoute><MarketPage /></ProtectedRoute>} />
        <Route path="/company/:ticker" element={<ProtectedRoute><CompanyPage /></ProtectedRoute>} />
        <Route path="/finance" element={<ProtectedRoute><FinancePage /></ProtectedRoute>} />
        <Route path="/shop" element={<Navigate to="/market" replace />} />
        <Route path="/portfolio" element={<ProtectedRoute><PortfolioPage /></ProtectedRoute>} />
        <Route path="/admin" element={<AdminRoute><AdminPage /></AdminRoute>} />
        <Route path="*" element={<Navigate to="/" />} />
      </Routes>
    </main>
    </>
  );
};

const App = () => (
  <BrowserRouter>
    <AuthProvider>
      <AppRoutes />
    </AuthProvider>
  </BrowserRouter>
);

export default App;
